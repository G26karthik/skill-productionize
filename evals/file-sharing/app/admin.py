import sys

from .auth import create_user
from .config import Config


def main(argv):
    if len(argv) != 2 or argv[0] != "create-user":
        print("usage: python -m app.admin create-user NAME", file=sys.stderr)
        return 2
    print(create_user(Config().db_path, argv[1]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
