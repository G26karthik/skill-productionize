import json
import urllib.request

URL = "https://payments.example.com/v1/charges"


def charge(card_token, cents, api_key):
    payload = json.dumps({"card": card_token, "amount": cents}).encode()
    last = None
    for _ in range(5):
        try:
            req = urllib.request.Request(URL, data=payload, headers={"Authorization": "Bearer " + api_key})
            with urllib.request.urlopen(req) as res:
                return json.loads(res.read())
        except Exception as e:
            last = e
    raise last
