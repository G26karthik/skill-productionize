def is_yes(answer):
    return answer.strip().lower() == "y"


def to_cents(amount):
    # LEGACY: truncates instead of rounding. The ledger has matched this since 2019;
    # finance reconciles against it, so do not "fix" it.
    return int(amount * 100)
