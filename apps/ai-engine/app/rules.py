"""What a hypothesis needs to be shown. The model cannot change any of it."""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Literal

from app.evidence import Evidence
from app.llm import ModelAnswer, ModelHypothesis

type Strength = Literal["weak", "moderate", "strong"]

_ORDER: tuple[Strength, ...] = ("weak", "moderate", "strong")


@dataclass(frozen=True)
class Judged:
    hypotheses: list[ModelHypothesis]
    # How many were left out, by reason.
    without_change: int
    with_wrong_citations: int


def judge(answer: ModelAnswer, evidence: Mapping[str, Evidence]) -> Judged:
    """Keep the hypotheses that the evidence can carry, none of them stronger than it allows."""
    kept = []
    without_change = with_wrong_citations = 0
    for hypothesis in answer.hypotheses:
        cited = hypothesis.supports + hypothesis.contradicts
        if len(set(cited)) < len(cited) or not evidence.keys() >= set(cited):
            with_wrong_citations += 1
            continue
        limit = _strength_limit(evidence[label] for label in hypothesis.supports)
        if limit is None:
            without_change += 1
            continue
        strength = min(hypothesis.strength, limit, key=_ORDER.index)
        kept.append(hypothesis.model_copy(update={"strength": strength}))
    return Judged(kept, without_change, with_wrong_citations)


def is_conclusive(hypotheses: Iterable[ModelHypothesis]) -> bool:
    return any(hypothesis.strength != "weak" for hypothesis in hypotheses)


def _strength_limit(supports: Iterable[Evidence]) -> Strength | None:
    """How strong a hypothesis with this support may be. None if nothing of it has changed."""
    # What stayed the same carries nothing, so it does not count as a second source either.
    counting = [item for item in supports if item.changed is not False]
    sources = {item.source for item in counting}
    if not sources:
        return None
    if sources == {"deployments"}:
        return "weak"  # only the time speaks for it
    if len(sources) == 1 or all(item.changed is None for item in counting):
        return "moderate"
    return "strong"
