from subject import format_bytes


def test_target():
    assert format_bytes(-0.0) == "0.0 B", "HUMANIZE_NEGATIVE_ZERO"


def test_normal():
    assert format_bytes(1500) == "1.5 kB"
    assert format_bytes(-1500) == "-1.5 kB"
