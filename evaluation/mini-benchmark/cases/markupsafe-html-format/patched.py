from html import escape


def format_html(value):
    if hasattr(value, "__html__"):
        return value.__html__()
    return escape(str(value))
