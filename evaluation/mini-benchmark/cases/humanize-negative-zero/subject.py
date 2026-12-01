def format_bytes(value):
    for unit in ("B", "kB", "MB"):
        if abs(value) < 1000 or unit == "MB":
            return f"{value:.1f} {unit}"
        value /= 1000
