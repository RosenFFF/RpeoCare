import os
from io import StringIO
from dotenv import load_dotenv


def reload_file(monkeypatch, override):
    monkeypatch.delenv("Interpolate", raising=False)
    load_dotenv(stream=StringIO("Name=bar\nInterpolate=${Name}/baz\n"), override=override)
    return os.environ["Interpolate"]


def test_override_true(monkeypatch):
    monkeypatch.setenv("Name", "foo")
    assert reload_file(monkeypatch, True) == "bar/baz", "HOLDOUT_OVERRIDE"


def test_override_false(monkeypatch):
    monkeypatch.setenv("Name", "foo")
    assert reload_file(monkeypatch, False) == "foo/baz"


def test_normal(monkeypatch):
    monkeypatch.delenv("Name", raising=False)
    assert reload_file(monkeypatch, False) == "bar/baz"
