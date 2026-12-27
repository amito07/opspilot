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
