from collections.abc import Mapping
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Settings:
    database_url: str = field(repr=False)
    llm_provider: str
    gemini_api_key: str | None = field(repr=False)
    gemini_model: str


def load_settings(env: Mapping[str, str]) -> Settings:
    database_url = env.get("DATABASE_URL", "").strip()
    if not database_url:
        raise ValueError("DATABASE_URL is required")

    return Settings(
        database_url=database_url,
        llm_provider=env.get("LLM_PROVIDER", "").strip() or "gemini",
        gemini_api_key=env.get("GEMINI_API_KEY", "").strip() or None,
        gemini_model=env.get("GEMINI_MODEL", "").strip() or "gemini-3.8-flash",
    )
