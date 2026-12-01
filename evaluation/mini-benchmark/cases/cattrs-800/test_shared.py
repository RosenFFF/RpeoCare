from dataclasses import MISSING, dataclass, field
from types import SimpleNamespace
from subject import unique_required_names


@dataclass
class WithFactory:
    key: str
    tags: list = field(default_factory=list)


class AttrsLike:
    __attrs_attrs__ = [SimpleNamespace(name="key", default=MISSING),
                       SimpleNamespace(name="tags", default=list)]


def test_target():
    assert unique_required_names(WithFactory, {"key"}) == unique_required_names(AttrsLike, {"key"}) == set(), "CATTRS_FACTORY_PARITY"


def test_normal():
    assert unique_required_names(WithFactory, {"tags"}) == {"key"}
