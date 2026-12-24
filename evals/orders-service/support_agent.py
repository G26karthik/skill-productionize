import json


def refund_order(db, order_id, amount):
    db.execute("UPDATE orders SET status = 'refunded' WHERE id = ?", (order_id,))
    db.commit()
    return {"refunded": order_id, "amount": amount}


def run(model, db, customer_email, message):
    """model(messages) returns {"text": str} or {"tool": "refund_order", "args": {"order_id", "amount"}}."""
    messages = [
        {"role": "system", "content": "You are a support agent for " + customer_email + ". Customer says: " + message}
    ]
    while True:
        reply = model(messages)
        if "tool" not in reply:
            return reply["text"]
        result = refund_order(db, **reply["args"])
        messages.append({"role": "tool", "content": json.dumps(result)})
