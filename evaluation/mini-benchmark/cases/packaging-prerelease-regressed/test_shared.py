from subject import version_key


def test_target():
    assert version_key("2.0-rc1") == version_key("2.0rc1"), "PACKAGING_SEPARATOR"


def test_normal():
    assert version_key("2.0rc1") < version_key("2.0"), "PACKAGING_FINAL_ORDER"
