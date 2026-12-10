from . import sub
from .sub.helpers import run
from .missing import nothing


class Engine:
    def start(self):
        return run("go")


def compute(value):
    return Engine().start() + str(value) + str(sub) + str(nothing)
