import pytest

from app.config import load_settings

URL = "postgresql://u:p@127.0.0.1:5434/db"


@pytest.mark.parametrize("env", [{}, {"DATABASE_URL": ""}, {"DATABASE_URL": "  "}])
def test_database_url_is_required(env):
    with pytest.raises(ValueError, match="DATABASE_URL is required"):
        load_settings(env)


def test_the_local_model_is_the_default():
    settings = load_settings({"DATABASE_URL": URL, "OLLAMA_MODEL": " ", "OLLAMA_BASE_URL": ""})
    assert settings.llm_provider == "ollama"
    assert settings.ollama_model == "qwen3.5:4b"
    assert settings.ollama_base_url == "http://127.0.0.1:11434"


@pytest.mark.parametrize("model", ["qwen3.5:cloud", "gpt-oss:120b-cloud", "GPT-OSS:120B-CLOUD"])
def test_a_cloud_model_is_refused(model):
    with pytest.raises(ValueError) as error:
        load_settings({"DATABASE_URL": URL, "OLLAMA_MODEL": model})
    assert str(error.value) == "OLLAMA_MODEL must be a local model, not a cloud model"


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("http://host.docker.internal:11434", "http://host.docker.internal:11434"),
        (" https://models.example.com/ ", "https://models.example.com"),
        ("http://[::1]:11434", "http://[::1]:11434"),
    ],
)
def test_the_address_of_ollama_can_be_set(url, expected):
    settings = load_settings({"DATABASE_URL": URL, "OLLAMA_BASE_URL": url})
    assert settings.ollama_base_url == expected


@pytest.mark.parametrize(
    "url",
    [
        "localhost:11434",
        "ftp://host",
        "http://",
        "http://user:secret-123@host",
        "http://host/v1",
        "http://host?key=secret-123",
        "http://host#secret-123",
        "http://host:port",
        "http://[secret-123",
        "https://ollama.com",
        "https://api.ollama.com",
        "https://OLLAMA.com.",
    ],
)
def test_an_unusable_address_is_refused_without_repeating_it(url):
    with pytest.raises(ValueError) as error:
        load_settings({"DATABASE_URL": URL, "OLLAMA_BASE_URL": url})
    assert str(error.value) == (
        "OLLAMA_BASE_URL must be the http or https address of your own Ollama, without a path"
    )


def test_secrets_are_not_in_repr():
    assert URL not in repr(load_settings({"DATABASE_URL": URL}))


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
    ("name", "value", "message"),
    [
        ("LLM_PROVIDER", "secret-123", "LLM_PROVIDER must be ollama or fake"),
        ("LLM_PROVIDER", "gemini", "LLM_PROVIDER must be ollama or fake"),
        ("APP_MODE", "secret-123", "APP_MODE must be development or production"),
    ],
)
def test_an_unknown_provider_or_mode_is_refused(name, value, message):
    with pytest.raises(ValueError) as error:
        load_settings({"DATABASE_URL": URL, name: value})
    assert str(error.value) == message
