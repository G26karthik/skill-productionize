import os


def save(data_dir, owner_id, name, data):
    relative = os.path.join(str(owner_id), name)
    target = os.path.join(data_dir, relative)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, "wb") as fh:
        fh.write(data)
    return relative


def read(data_dir, relative):
    with open(os.path.join(data_dir, relative), "rb") as fh:
        return fh.read()


def remove(data_dir, relative):
    try:
        os.remove(os.path.join(data_dir, relative))
    except FileNotFoundError:
        pass
