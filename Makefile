.PHONY: install install-dev test test-verbose test-security lint format check security run run-headless clean help
SHELL := /bin/bash

PYTHON ?= python3
VENV := .venv
PIP := $(VENV)/bin/pip
PYTEST := $(VENV)/bin/python -m pytest
RUFF := $(VENV)/bin/ruff
ORCH_NODE ?= 0
ORCH_NODE_CMD = cd orchestrator && timeout 1200 node --import ./bin/no-window.mjs --import ./tests/support/real-home-guard.mjs --test --test-isolation=none "tests/**/*.test.mjs"

help:  ## Show this help message
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

install:  ## Install production dependencies
	$(PYTHON) -m venv $(VENV)
	$(PIP) install --upgrade pip
	$(PIP) install -r requirements.txt

install-dev:  ## Install development dependencies (testing, linting, security)
	$(PYTHON) -m venv $(VENV)
	$(PIP) install --upgrade pip
	$(PIP) install -r requirements-dev.txt
	@if [ -f $(VENV)/bin/pre-commit ]; then $(VENV)/bin/pre-commit install; fi

test:  ## Run test suite (stop on first failure; waits for the box-wide suite lock)
	@if [ "$${FROOD_SUITE_LOCK_HELD:-0}" = "1" ]; then "$(CURDIR)/orchestrator/ops/workstation/suite-run.sh" --name pytest -- $(PYTEST) tests/ -x -q || exit $$?; \
	if [ "$(ORCH_NODE)" = "1" ]; then \
	if git rev-parse --verify -q origin/main >/dev/null 2>&1 && git diff --quiet origin/main -- orchestrator/ >/dev/null 2>&1 && test -z "$$(git ls-files --others --exclude-standard -- orchestrator/)"; then \
	echo "make check: orchestrator/ unchanged vs origin/main, node suite skipped"; \
	else \
	echo "make check: orchestrator/ changed vs origin/main, running the orchestrator node suite"; \
	( unset MAKEFLAGS MFLAGS MAKELEVEL ORCH_NODE; exec env FROOD_SUITE_LOCK_HELD=1 sh -c '$(ORCH_NODE_CMD)' ); \
	fi; fi; exit $$?; fi; \
	. "$(CURDIR)/orchestrator/ops/workstation/suite-lock.sh"; \
	suite_lock_acquire "frood make test ($(CURDIR))" || exit 1; \
	pid=; \
	# TERM/INT cleanup waits up to 12 s: with $$pid now the suite-run.sh wrapper, \
	# the wait must cover its unit stop (TimeoutStopSec 10 + margin) so the lock \
	# is released only after the unit's processes are dead; \
	cleanup_term() { if [ -n "$$pid" ]; then kill -TERM $$pid 2>/dev/null; \
	  i=0; while kill -0 $$pid 2>/dev/null && [ $$i -lt 120 ]; do sleep 0.1; i=$$((i+1)); done; \
	  kill -KILL $$pid 2>/dev/null; wait $$pid 2>/dev/null; fi; \
	  suite_lock_release; exit 143; }; \
	cleanup_int() { if [ -n "$$pid" ]; then kill -TERM $$pid 2>/dev/null; \
	  i=0; while kill -0 $$pid 2>/dev/null && [ $$i -lt 120 ]; do sleep 0.1; i=$$((i+1)); done; \
	  kill -KILL $$pid 2>/dev/null; wait $$pid 2>/dev/null; fi; \
	  suite_lock_release; exit 130; }; \
	trap cleanup_term TERM; trap cleanup_int INT; \
	FROOD_SUITE_LOCK_HELD=1 "$(CURDIR)/orchestrator/ops/workstation/suite-run.sh" --name pytest -- $(PYTEST) tests/ -x -q & pid=$$!; \
	wait $$pid; rc=$$?; \
	if [ "$$rc" = "0" ] && [ "$(ORCH_NODE)" = "1" ]; then \
	if git rev-parse --verify -q origin/main >/dev/null 2>&1 && git diff --quiet origin/main -- orchestrator/ >/dev/null 2>&1 && test -z "$$(git ls-files --others --exclude-standard -- orchestrator/)"; then \
	echo "make check: orchestrator/ unchanged vs origin/main, node suite skipped"; \
	else \
	echo "make check: orchestrator/ changed vs origin/main, running the orchestrator node suite"; \
	( unset MAKEFLAGS MFLAGS MAKELEVEL ORCH_NODE; exec env FROOD_SUITE_LOCK_HELD=1 sh -c '$(ORCH_NODE_CMD)' ) & pid=$$!; \
	wait $$pid; rc=$$?; \
	fi; fi; \
	trap - TERM INT; \
	suite_lock_release; exit $$rc

test-verbose:  ## Run tests with verbose output
	$(PYTEST) tests/ -v

test-security:  ## Run security-focused tests only
	$(PYTEST) tests/test_security.py tests/test_sandbox.py tests/test_command_filter.py -v

lint:  ## Run linter (ruff check)
	$(RUFF) check .

format:  ## Format code (ruff format + auto-fix)
	$(RUFF) format .
	$(RUFF) check --fix .

check:  ## Run all checks (lint + tests)
	@$(MAKE) lint
	@$(MAKE) test ORCH_NODE=1

security:  ## Run security scanning (bandit + safety)
	$(VENV)/bin/bandit -r . -x tests,.venv,venv -ll
	$(VENV)/bin/safety check -r requirements.txt 2>/dev/null || true

run:  ## Start Frood (dashboard at http://localhost:8000)
	$(VENV)/bin/python frood.py

run-headless:  ## Start Frood without dashboard
	$(VENV)/bin/python frood.py --no-dashboard

clean:  ## Remove generated files and caches
	find . -type d -name __pycache__ -exec rm -rf {} + 2>/dev/null || true
	find . -type f -name '*.pyc' -delete 2>/dev/null || true
	rm -rf .pytest_cache .ruff_cache .mypy_cache htmlcov .coverage
