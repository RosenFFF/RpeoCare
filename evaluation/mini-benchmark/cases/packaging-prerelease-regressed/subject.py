import re


def version_key(text):
    match = re.fullmatch(r"(\d+)\.(\d+)(?:(rc)(\d+))?", text)
    if match is None:
        return None
    major, minor, label, serial = match.groups()
    return int(major), int(minor), int(label is None), int(serial or 0)
