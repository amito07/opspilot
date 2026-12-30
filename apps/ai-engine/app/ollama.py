import asyncio
import json
import logging
import time

from httpx import Timeout, TransportError
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langchain_ollama import ChatOllama
from langsmith import tracing_context
from ollama import ResponseError

from app.llm import LlmFailed, ModelAnswer

# Printed as one JSON line each, like the lines of the worker.
logger = logging.getLogger("app.worker")

_CONNECT_SECONDS = 5


class OllamaProvider:
    """Asks a local model through LangChain. Nothing is sent to any other address."""

    is_test = False

    def __init__(self, base_url: str, model: str, *, call_seconds: float = 300) -> None:
        self.model: str | None = model
        self._call_seconds = call_seconds
        self._chat = ChatOllama(
            base_url=base_url,
            model=model,
            reasoning=False,  # with it, the model can use up its limit without an answer
            temperature=0.2,
            num_ctx=8192,
            num_predict=3000,
            format=ModelAnswer.model_json_schema(),
            client_kwargs={
                "trust_env": False,  # ignores the proxy settings of the environment
                "follow_redirects": False,
                "timeout": Timeout(None, connect=_CONNECT_SECONDS),
            },
        )

    async def analyze(self, instructions: str, data: str) -> str:
        started = time.monotonic()
        # The errors are replaced, because their text can hold telemetry or the address.
        try:
            # LangChain reads the answer in pieces, and an HTTP timeout would limit only each piece.
            async with asyncio.timeout(self._call_seconds):
                # If the environment asks for it, LangSmith sends the prompt to its own servers.
                with tracing_context(enabled=False):
                    message = await self._chat.ainvoke(
                        [SystemMessage(instructions), HumanMessage(data)]
                    )
        except TimeoutError:
            raise LlmFailed("timeout") from None
        except TransportError:
            raise LlmFailed("llm_unavailable") from None
        except ResponseError as error:
            is_missing = error.status_code == 404
            raise LlmFailed("llm_model_missing" if is_missing else "llm_error") from None

        self._log_call(message, time.monotonic() - started)
        done_reason = message.response_metadata.get("done_reason")
        if done_reason is None:  # the last piece never came
            raise LlmFailed("llm_unavailable")
        if done_reason != "stop":
            raise LlmFailed("invalid_model_output")
        return message.text

    def _log_call(self, message: AIMessage, seconds: float) -> None:
        usage = message.usage_metadata
        fields = {
            "event": "model_called",
            "model": self.model,
            "inputTokens": usage["input_tokens"] if usage else None,
            "outputTokens": usage["output_tokens"] if usage else None,
            "durationMs": round(seconds * 1000),
        }
        logger.info(json.dumps(fields))
