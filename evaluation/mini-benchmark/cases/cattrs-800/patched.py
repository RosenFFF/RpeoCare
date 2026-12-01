from dataclasses import MISSING, fields, is_dataclass


def unique_required_names(model, other_names):
    specs = fields(model) if is_dataclass(model) else model.__attrs_attrs__
    return {spec.name for spec in specs
            if spec.name not in other_names and spec.default is MISSING
            and getattr(spec, "default_factory", MISSING) is MISSING}
