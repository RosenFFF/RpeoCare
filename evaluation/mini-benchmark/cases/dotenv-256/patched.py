import os
import re


def resolve_nested_variables(values, override=False):
    new_values = {}
    for key, value in values:
        def replacement(match):
            name = match.group(1)
            if override and name in new_values:
                return new_values[name]
            return os.getenv(name, new_values.get(name, ""))
        new_values[key] = re.sub(r"\$\{(\w+)\}", replacement, value)
    return new_values


def load_dotenv(stream, override=False):
    values = (line.rstrip("\n").split("=", 1) for line in stream)
    for key, value in resolve_nested_variables(values, override).items():
        if override or key not in os.environ:
            os.environ[key] = value
