# Learn golden fixtures

`golden-children.json` pins the regression output of `bin/frood-learn.mjs` phase 1
for the synthetic children fixtures (see `tests/test_frood_learn_cli.py`):
`test_golden_children_review` runs the CLI against the `fixture_children_home`
mixed home and the `cc-clean.jsonl` / `cc-denied-board.jsonl` Claude Code child
transcripts, then compares the normalised `children` array and the stream-level
`findings` list here.

Volatile fields are normalised before comparison: absolute `HOME` tmp paths ->
`<HOME>`, ISO timestamps -> `<TS>`, durations/elapsed -> `<N>`.

To regenerate from the current (unmodified) code:

    LEARN_GOLDEN_UPDATE=1 .venv/bin/python -m pytest tests/test_frood_learn_cli.py::test_golden_children_review -q

then commit the rewritten `golden-children.json` and re-run without the env var.
