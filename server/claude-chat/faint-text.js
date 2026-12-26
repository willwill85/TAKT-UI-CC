'use strict';

// Claude Code's own text in its input box (placeholder, suggested next message) differs from what the user typed only
// by its look: dim in the dark themes, grey in the light ones. Typed text has the default colour, a command or a file
// name a real one. Python, shared by the scripts that read the screen on a node.
const FAINT_PY = String.raw`
def grey_colour(codes):
    # the arguments of an SGR 38: ["5", n] or ["2", r, g, b]
    try:
        n = [int(c or 0) for c in codes]
    except ValueError:
        return False
    if n[:1] == [2] and len(n) >= 4:
        r, g, b = n[1:4]
    elif n[:1] == [5] and len(n) >= 2:
        if n[1] == 8:
            return True
        if n[1] >= 232:
            r = g = b = 8 + (n[1] - 232) * 10
        elif n[1] >= 16:
            r, g, b = [0 if v == 0 else 55 + v * 40 for v in ((n[1] - 16) // 36, (n[1] - 16) // 6 % 6, (n[1] - 16) % 6)]
        else:
            return False
    else:
        return False
    return max(r, g, b) - min(r, g, b) <= 12 and 50 <= r <= 205  # near black and near white are text colours

def sgr_state(params, state):
    # state: (dim, inverse, grey), before and after an SGR sequence with these parameters
    dim, inv, grey = state
    codes = re.split(r"[;:]", params) if params else ["0"]
    k = 0
    while k < len(codes):
        c = codes[k] or "0"
        if c == "0": dim = inv = grey = False
        elif c == "2": dim = True
        elif c == "22": dim = False
        elif c == "7": inv = True
        elif c == "27": inv = False
        elif c == "90": grey = True
        elif re.match(r"^(3[0-79]|9[1-7])$", c): grey = False
        elif c in ("38", "48", "58"):
            size = {"5": 2, "2": 4}.get(codes[k + 1] if k + 1 < len(codes) else "", 0)
            if c == "38": grey = grey_colour(codes[k + 1:k + 1 + size])
            k += size
        k += 1
    return dim, inv, grey
`.trim();

module.exports = { FAINT_PY };
