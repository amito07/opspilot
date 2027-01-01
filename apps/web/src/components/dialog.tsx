'use client'

import { type ReactNode, useId, useLayoutEffect, useRef } from 'react'
import { useSubmit } from '@/lib/use-submit'
import { Form } from './form'

/** Open for as long as it is on the page. The browser keeps the focus in it, and gives it back afterwards. */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const element = useRef<HTMLDialogElement>(null)
  const isShown = useRef(false)
  const id = useId()
  useLayoutEffect(() => {
    const dialog = element.current!
    isShown.current = true
    dialog.showModal()
    return () => {
      isShown.current = false
      dialog.close()
    }
  }, [])
  return (
    <dialog
      ref={element}
      aria-labelledby={id}
      onCancel={(event) => {
        // Whoever opened it decides.
        event.preventDefault()
        onClose()
      }}
      onClose={({ currentTarget }) => {
        // Browsers let a page refuse only a few presses of Escape, and then close it themselves.
        if (!isShown.current || currentTarget.open) return
        currentTarget.showModal()
        onClose()
      }}
    >
      <h2 id={id}>{title}</h2>
      {children}
    </dialog>
  )
}

export function CancelButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick}>
      Cancel
    </button>
  )
}

/** Asks before something that cannot simply be undone. */
export function Confirmation<T>({
  title,
  button,
  send,
  done,
  onClose,
  children,
}: {
  title: string
  button: string
  send: () => Promise<T>
  done: (result: T) => void
  onClose: () => void
  children: ReactNode
}) {
  const form = useSubmit(send, done)
  return (
    <Dialog title={title} onClose={onClose}>
      <Form form={form} button={button} more={<CancelButton onClick={onClose} />}>
        {children}
      </Form>
    </Dialog>
  )
}
