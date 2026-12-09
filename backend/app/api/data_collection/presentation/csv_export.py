"""CSV text handling for product and audit exports."""

# Some spreadsheet locales also read full-width operators as formula prefixes.
_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r", "\n", "\uff1d", "\uff0b", "\uff0d", "\uff20")


def csv_safe(value: object) -> object:
    """Prefix user text a spreadsheet would evaluate with a quote so it stays text."""
    if isinstance(value, str) and value.startswith(_FORMULA_PREFIXES):
        return f"'{value}"
    return value
