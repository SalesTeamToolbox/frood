# Dependency Health Agent

## Purpose

Check model availability and pinned Python dependencies. Separate provider outages from configuration mistakes.
Use `core/agent_manager.py` for category defaults and discovered tiers, and `requirements.txt` for dependencies.

### External APIs

- **OpenRouter model list:** `GET https://openrouter.ai/api/v1/models` (no auth required) — returns `{"data": [{"id": "model-id", ...}]}`
- **PyPI package info:** `GET https://pypi.org/pypi/<package>/json` — returns `{"info": {"version": "X.Y.Z"}}`

## Analysis Steps

1. Read `PROVIDER_MODELS` and the refresh functions that populate `PROVIDER_TIERS` in `core/agent_manager.py`.
   Group model IDs by provider and distinguish static defaults from discovered models.
2. Compare only OpenRouter IDs with the OpenRouter catalog. For other providers, use their own catalog.
   Report a model as unverified if the provider is unreachable or the account may lack access.
3. Trace fallback choices through `get_fallback_models`. Check strict gateway routes separately in
   `dashboard/gateway.py`. A gateway refusal does not trigger provider substitution.

4. **Check pip dependencies:**
   Read `requirements.txt`. For each package with a pinned version (e.g., `openai==1.x.x`), fetch `https://pypi.org/pypi/<package>/json` and compare `info.version` (latest) against the pinned version. Flag packages that are:
   - 1+ **major** version behind (CRITICAL — likely breaking changes)
   - 2+ **minor** versions behind (WARN — may have useful fixes/features)
   - Packages without pinned versions (INFO — could cause reproducibility issues)

5. **Check for security advisories:**
   Run `pip audit` (if available) or `safety check -r requirements.txt` to identify known CVEs in pinned package versions. If neither tool is available, note this as a gap and recommend installation.

## Output Format

```
# Dependency Health Report

## Model Availability

### By Provider
| Provider | Total | Alive | Dead | Renamed |
|----------|-------|-------|------|---------|
| OpenRouter | N | N | N | N |
| Gemini | N | -- | -- | -- |

### OpenRouter Model Status
| Model ID | Status | Notes |
|----------|--------|-------|
| openrouter/model-name | ALIVE | -- |
| openrouter/dead-model | DEAD | Not found in API response |
| openrouter/old-name | RENAMED | Now available as new-name |

## Stale Fallbacks
| File | Line | Model ID | Status | Impact |
|------|------|----------|--------|--------|
| core/agent_manager.py | <line> | <model ID> | <status> | <affected category> |

## Package Versions
| Package | Pinned | Latest | Behind | Action |
|---------|--------|--------|--------|--------|
| openai | 1.30.0 | 1.35.0 | 5 minor | Update recommended |
| fastapi | 0.110.0 | 0.115.0 | 5 minor | Update recommended |
| qdrant-client | 1.17.0 | 1.17.0 | Current | -- |

## Security Advisories
[Any CVEs found by pip audit or safety check, with severity and affected package]

## Summary
- Models: N alive, N dead, N renamed
- Packages: N current, N outdated, N with CVEs
- Action items: [prioritized list of fixes]
```
