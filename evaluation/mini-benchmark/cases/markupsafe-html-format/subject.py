from html import escape


def format_html(value):
    return escape(str(value))
