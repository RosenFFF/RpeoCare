from subject import flag_value


def test_target():
    first = flag_value(list)
    second = flag_value(list)
    assert first == [] and second == [] and first is not second, "CLICK_FRESH_DEFAULT"


def test_normal():
    assert flag_value(True) is True
    assert flag_value(True, False) is False
