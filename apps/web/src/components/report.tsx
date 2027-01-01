'use client'

import { type ReactNode, useId, useState } from 'react'
import type { Hypothesis, Report } from '@/lib/types'
import { evidenceAnchor, EvidenceItem } from './evidence'
import { Reviews } from './review'
import { Time } from './time'

const STRENGTHS: Record<string, { text: string; look: string }> = {
  strong: { text: 'Strong evidence', look: 'good' },
  moderate: { text: 'Moderate evidence', look: 'warn' },
  weak: { text: 'Weak evidence', look: 'plain' },
}

/** What an investigation found. Every text in it can come from telemetry or a model, so all of it is plain text. */
export function ReportView({
  investigationId,
  report,
  reload,
}: {
  investigationId: string
  report: Report
  reload: () => void
}) {
  const { hypotheses, evidence, timeline, nextSteps, dataGaps } = report
  // By label. Those that were closed again are false, and keep what was loaded.
  const [opened, setOpened] = useState<Record<string, boolean>>({})
  const summaries = new Map(evidence.map(({ label, summary }) => [label, summary]))
  const show = (label: string) => {
    setOpened((earlier) => ({ ...earlier, [label]: true }))
    document.getElementById(evidenceAnchor(label))?.focus()
  }
  const label = (name: string) =>
    summaries.has(name) ? (
      <a
        href={`#${evidenceAnchor(name)}`}
        onClick={(event) => {
          event.preventDefault()
          show(name)
        }}
      >
        {name}
      </a>
    ) : (
      <span>{name}</span>
    )
  const citations = (labels: string[]) =>
    labels.length === 0 ? (
      <p className="soft">None found</p>
    ) : (
      <ul>
        {labels.map((name) => (
          <li key={name}>
            {label(name)} <bdi>{summaries.get(name)}</bdi>
          </li>
        ))}
      </ul>
    )

  return (
    <>
      <div className="warning">
        <Origin report={report} />
      </div>
      <section className="card">
        <h2>Summary</h2>
        <p className="written">{report.summary}</p>
      </section>
      <section className="card">
        <h2>Explanations</h2>
        <Conclusion report={report} />
        {hypotheses.map((hypothesis) => (
          <Explanation key={hypothesis.id} hypothesis={hypothesis} citations={citations} reload={reload} />
        ))}
      </section>
      {timeline.length > 0 && (
        <section className="card">
          <h2>What changed</h2>
          <ol className="list">
            {timeline.map(({ at, evidence: name, text }) => (
              <li key={name + at}>
                <p className="soft">
                  <Time at={at} />
                </p>
                <p>
                  {label(name)} <bdi>{text}</bdi>
                </p>
              </li>
            ))}
          </ol>
        </section>
      )}
      <Texts title="Next steps" texts={nextSteps} />
      <Texts title="What is not known" texts={dataGaps} />
      {evidence.length > 0 && (
        <section className="card">
          <h2>Evidence</h2>
          <p className="soft">Open one to see an example and what was searched.</p>
          <ul className="list">
            {evidence.map((item) => (
              <li key={item.id}>
                <EvidenceItem
                  investigationId={investigationId}
                  evidence={item}
                  isOpen={opened[item.label] === true}
                  wasOpened={item.label in opened}
                  onToggle={() => setOpened((earlier) => ({ ...earlier, [item.label]: !earlier[item.label] }))}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}

function Origin({ report: { testOutput, model } }: { report: Report }) {
  if (testOutput) return <p>Test output. It says nothing about the incident.</p>
  if (model === null) return <p>No model was asked, because nothing was found.</p>
  return <p>Written by {model}, an AI model. It can be wrong: check each explanation against its evidence.</p>
}

/** What it means if there is no clear cause. */
function Conclusion({ report: { hypotheses, model } }: { report: Report }) {
  const goOn = 'See below what is not known, or follow up with a hint where to look.'
  if (hypotheses.length === 0) {
    if (model === null) return <p>None, because there was nothing to explain.</p>
    return <p>No cause found. That is a valid result: nothing that changed explains the incident clearly. {goOn}</p>
  }
  if (hypotheses.some(({ strength }) => strength !== 'weak')) return null
  return <p>No clear cause. These explanations have only weak evidence. {goOn}</p>
}

function Explanation({
  hypothesis,
  citations,
  reload,
}: {
  hypothesis: Hypothesis
  citations: (labels: string[]) => ReactNode
  reload: () => void
}) {
  const id = useId()
  const { text, look } = STRENGTHS[hypothesis.strength] ?? { text: hypothesis.strength, look: 'plain' }
  return (
    <article aria-labelledby={id}>
      <h3 id={id} className="written">
        {hypothesis.statement}
      </h3>
      <p>
        <span className={`tag ${look}`}>{text}</span>
      </p>
      <h4>Supports</h4>
      {citations(hypothesis.supports)}
      <h4>Contradicts</h4>
      {citations(hypothesis.contradicts)}
      <Reviews hypothesis={hypothesis} reload={reload} />
    </article>
  )
}

function Texts({ title, texts }: { title: string; texts: string[] }) {
  if (texts.length === 0) return null
  return (
    <section className="card">
      <h2>{title}</h2>
      <ul>
        {texts.map((text, index) => (
          <li key={index}>
            <bdi>{text}</bdi>
          </li>
        ))}
      </ul>
    </section>
  )
}
