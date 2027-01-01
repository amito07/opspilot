"""What a hypothesis needs to be shown. The model cannot change any of it."""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import timedelta
from typing import Literal

from app.evidence import Evidence
from app.llm import ModelAnswer, ModelHypothesis

type Strength = Literal["weak", "moderate", "strong"]

# A deployment can be reported when it ends, and has an effect before that.
_DEPLOYMENT_TAKES = timedelta(minutes=5)

_ORDER: tuple[Strength, ...] = ("weak", "moderate", "strong")


@dataclass(frozen=True)
class Judged:
    hypotheses: list[ModelHypothesis]
    # How many were left out, by reason.
    without_change: int
    with_wrong_citations: int
    # How many were kept as weak, because they blame a deployment for what began before it.
    with_late_deployment: int

    @property
    def needs_repair(self) -> bool:
        """Whether the model made a mistake that it could correct."""
        return self.with_wrong_citations > 0 or self.with_late_deployment > 0


def judge(answer: ModelAnswer, evidence: Mapping[str, Evidence]) -> Judged:
    """Keep the hypotheses that the evidence can carry, none of them stronger than it allows."""
    kept = []
    without_change = with_wrong_citations = with_late_deployment = 0
    for hypothesis in answer.hypotheses:
        cited = hypothesis.supports + hypothesis.contradicts
        if len(set(cited)) < len(cited) or not evidence.keys() >= set(cited):
            with_wrong_citations += 1
            continue
        limit = _strength_limit(evidence[label] for label in hypothesis.supports)
        if limit is None:
            without_change += 1
            continue
        if _has_late_deployment([evidence[label] for label in hypothesis.supports]):
            with_late_deployment += 1
            limit = "weak"
        strength = min(hypothesis.strength, limit, key=_ORDER.index)
        kept.append(hypothesis.model_copy(update={"strength": strength}))
    return Judged(kept, without_change, with_wrong_citations, with_late_deployment)


def is_conclusive(hypotheses: Iterable[ModelHypothesis]) -> bool:
    return any(hypothesis.strength != "weak" for hypothesis in hypotheses)


def _has_late_deployment(supports: list[Evidence]) -> bool:
    """Whether a deployment is cited together with something that began well before it."""
    deployments = [item.first_at for item in supports if item.source == "deployments"]
    began = [
        item.first_at
        for item in supports
        if item.source != "deployments" and item.changed and item.is_start
    ]
    return bool(deployments and began) and min(began) < max(deployments) - _DEPLOYMENT_TAKES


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
