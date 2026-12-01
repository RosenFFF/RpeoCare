def flag_value(default, supplied=None):
    if supplied is not None:
        return supplied
    return default() if callable(default) else default
