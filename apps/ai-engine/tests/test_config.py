import pytest

from app.config import load_settings

URL = "postgresql://u:p@127.0.0.1:5434/db"


@pytest.mark.parametrize("env", [{}, {"DATABASE_URL": ""}, {"DATABASE_URL": "  "}])
def test_database_url_is_required(env):
    with pytest.raises(ValueError, match="DATABASE_URL is required"):
        load_settings(env)


def test_blank_gemini_key_is_allowed():
    settings = load_settings({"DATABASE_URL": URL, "GEMINI_API_KEY": ""})
    assert settings.gemini_api_key is None
    assert settings.llm_provider == "gemini"
    assert settings.gemini_model == "gemini-3.8-flash"


def test_secrets_are_not_in_repr():
    settings = load_settings({"DATABASE_URL": URL, "GEMINI_API_KEY": "key-123"})
    assert settings.gemini_api_key == "key-123"
    assert "key-123" not in repr(settings)
    assert URL not in repr(settings)


def test_the_mode_defaults_to_production():
    assert load_settings({"DATABASE_URL": URL}).app_mode == "production"
    assert load_settings({"DATABASE_URL": URL, "APP_MODE": " "}).app_mode == "production"


def test_the_fake_model_is_allowed_in_development_mode():
    settings = load_settings(
        {"DATABASE_URL": URL, "LLM_PROVIDER": "fake", "APP_MODE": "development"}
    )
    assert (settings.llm_provider, settings.app_mode) == ("fake", "development")


@pytest.mark.parametrize("mode", [{}, {"APP_MODE": "production"}])
def test_the_fake_model_is_refused_in_production_mode(mode):
    with pytest.raises(ValueError, match="LLM_PROVIDER=fake is not allowed in production mode"):
        load_settings({"DATABASE_URL": URL, "LLM_PROVIDER": "fake", **mode})


@pytest.mark.parametrize(
    ("name", "message"),
    [
        ("LLM_PROVIDER", "LLM_PROVIDER must be gemini or fake"),
        ("APP_MODE", "APP_MODE must be development or production"),
    ],
)
def test_an_unknown_provider_or_mode_is_refused(name, message):
    with pytest.raises(ValueError) as error:
        load_settings({"DATABASE_URL": URL, name: "secret-123"})
    assert str(error.value) == message
