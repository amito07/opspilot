from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Literal
from urllib.parse import urlsplit

AppMode = Literal["development", "production"]
ProviderName = Literal["ollama", "fake"]

APP_MODES: tuple[AppMode, ...] = ("development", "production")
PROVIDER_NAMES: tuple[ProviderName, ...] = ("ollama", "fake")


@dataclass(frozen=True)
class Settings:
    database_url: str = field(repr=False)
    app_mode: AppMode
    llm_provider: ProviderName
    ollama_base_url: str = field(repr=False)
    ollama_model: str


def load_settings(env: Mapping[str, str]) -> Settings:
    database_url = env.get("DATABASE_URL", "").strip()
    if not database_url:
        raise ValueError("DATABASE_URL is required")

    # The errors do not repeat the value, which could be a secret in the wrong place.
    app_mode = env.get("APP_MODE", "").strip() or "production"
    if app_mode not in APP_MODES:
        raise ValueError("APP_MODE must be development or production")
    llm_provider = env.get("LLM_PROVIDER", "").strip() or "ollama"
    if llm_provider not in PROVIDER_NAMES:
        raise ValueError("LLM_PROVIDER must be ollama or fake")
    if llm_provider == "fake" and app_mode == "production":
        raise ValueError("LLM_PROVIDER=fake is not allowed in production mode")
    ollama_model = env.get("OLLAMA_MODEL", "").strip() or "qwen3.5:4b"
    # Ollama sends what a cloud model is asked to its own servers.
    if ollama_model.lower().endswith((":cloud", "-cloud")):
        raise ValueError("OLLAMA_MODEL must be a local model, not a cloud model")
    ollama_base_url = env.get("OLLAMA_BASE_URL", "").strip() or "http://127.0.0.1:11434"
    ollama_base_url = ollama_base_url.removesuffix("/")
    if not _is_own_server(ollama_base_url):
        raise ValueError(
            "OLLAMA_BASE_URL must be the http or https address of your own Ollama, without a path"
        )

    return Settings(
        database_url=database_url,
        app_mode=app_mode,
        llm_provider=llm_provider,
        ollama_base_url=ollama_base_url,
        ollama_model=ollama_model,
    )


def _is_own_server(url: str) -> bool:
    """Whether this is only a scheme, a host and a port, and not Ollama's cloud."""
    if any(char in "@?#" or char.isspace() for char in url):
        return False
    try:
        parts = urlsplit(url)
        _ = parts.port  # raises an error for a bad port
    except ValueError:
        return False
    host = (parts.hostname or "").rstrip(".")
    if parts.scheme not in ("http", "https") or not host or parts.path:
        return False
    return host != "ollama.com" and not host.endswith(".ollama.com")
