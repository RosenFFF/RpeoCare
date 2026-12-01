from dataclasses import dataclass, field

from attrs import define, Factory
from cattrs import Converter
from cattrs.disambiguators import create_default_dis_func


@dataclass
class Plain:
    key: str


@dataclass
class DC:
    key: str
    tags: list = field(default_factory=list)


@define
class Attrs:
    key: str
    tags: list = Factory(list)


def ambiguous(model):
    try:
        create_default_dis_func(Converter(), model, Plain)
    except TypeError as error:
        if "Could not disambiguate" not in str(error):
            raise
        return True
    return False


def test_factory_parity():
    assert ambiguous(DC) and ambiguous(Attrs), "CATTRS_FACTORY_PARITY"


def test_required_key():
    @dataclass
    class Named:
        name: str

    choose = create_default_dis_func(Converter(), Named, Plain)
    assert choose({"name": "value"}) is Named
    assert choose({"key": "value"}) is Plain
