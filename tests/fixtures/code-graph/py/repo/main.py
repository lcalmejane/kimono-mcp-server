import os
import pkg.core
from pkg.sub import helpers

INPUT = "assets/input.txt"


def main():
    return pkg.core.compute(helpers.run(INPUT)) + os.sep
