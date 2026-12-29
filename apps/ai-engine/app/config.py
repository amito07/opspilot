from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Literal

AppMode = Literal["development", "production"]
ProviderName = Literal["gemini", "fake"]

APP_MODES: tuple[AppMode, ...] = ("development", "production")
PROVIDER_NAMES: tuple[ProviderName, ...] = ("gemini", "fake")


@dataclass(frozen=True)
class Settings:
    database_url: str = field(repr=False)
    app_mode: AppMode
    llm_provider: ProviderName
    gemini_api_key: str | None = field(repr=False)
    gemini_model: str


def load_settings(env: Mapping[str, str]) -> Settings:
    database_url = env.get("DATABASE_URL", "").strip()
    if not database_url:
        raise ValueError("DATABASE_URL is required")

    # The errors do not repeat the value, which could be a secret in the wrong place.
    app_mode = env.get("APP_MODE", "").strip() or "production"
    if app_mode not in APP_MODES:
        raise ValueError("APP_MODE must be development or production")
    llm_provider = env.get("LLM_PROVIDER", "").strip() or "gemini"
    if llm_provider not in PROVIDER_NAMES:
        raise ValueError("LLM_PROVIDER must be gemini or fake")
    if llm_provider == "fake" and app_mode == "production":
        raise ValueError("LLM_PROVIDER=fake is not allowed in production mode")

    return Settings(
        database_url=database_url,
        app_mode=app_mode,
        llm_provider=llm_provider,
        gemini_api_key=env.get("GEMINI_API_KEY", "").strip() or None,
        gemini_model=env.get("GEMINI_MODEL", "").strip() or "gemini-3.8-flash",
    )
