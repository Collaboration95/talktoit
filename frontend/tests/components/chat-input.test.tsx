import { createRef } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ChatInput } from '@/components/chat-input'

function setupResizeEnv(width: number, scrollHeight: number, withRO = true) {
  type SavedProp = { target: object; key: PropertyKey; desc: PropertyDescriptor | undefined }
  type ObserverRecord = { cb: ResizeObserverCallback; targets: Set<Element> }
  const saved: SavedProp[] = []
  onTestFinished(() => {
    vi.restoreAllMocks()
    for (const { target, key, desc } of saved.reverse()) {
      if (desc) Object.defineProperty(target, key, desc)
      else Reflect.deleteProperty(target, key)
    }
  })
  const override = (target: object, key: PropertyKey, value: unknown) => {
    if (!saved.some((item) => item.target === target && item.key === key)) {
      saved.push({ target, key, desc: Object.getOwnPropertyDescriptor(target, key) })
    }
    Object.defineProperty(target, key, { configurable: true, writable: true, value })
  }

  const observers = new Map<ResizeObserver, ObserverRecord>()
  const frames = new Map<number, FrameRequestCallback>()
  let lastFrame: FrameRequestCallback | null = null
  let nextId = 1
  const state = { width, scrollHeight, reads: 0, scheduled: 0, cancelled: 0, observes: 0 }
  const rect = (w: number, h: number): DOMRect => ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: w,
    bottom: h,
    width: w,
    height: h,
    toJSON: () => ({}),
  })
  const proto = HTMLElement.prototype
  const origRect = proto.getBoundingClientRect
  const origClientH = Object.getOwnPropertyDescriptor(proto, 'clientHeight')?.get
  const origScrollH = Object.getOwnPropertyDescriptor(proto, 'scrollHeight')?.get
  vi.spyOn(proto, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this instanceof HTMLTextAreaElement ? rect(state.width, 48) : origRect.call(this)
  })
  vi.spyOn(proto, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this instanceof HTMLTextAreaElement) return Number.parseFloat(this.style.height) || 48
    return origClientH ? Number(origClientH.call(this)) : 0
  })
  vi.spyOn(proto, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this instanceof HTMLTextAreaElement) {
      state.reads += 1
      return state.scrollHeight
    }
    return origScrollH ? Number(origScrollH.call(this)) : 0
  })
  override(
    globalThis,
    'ResizeObserver',
    withRO
      ? class implements ResizeObserver {
          constructor(private readonly cb: ResizeObserverCallback) {}
          observe(target: Element) {
            state.observes += 1
            const record = observers.get(this)
            if (record) record.targets.add(target)
            else observers.set(this, { cb: this.cb, targets: new Set([target]) })
          }
          unobserve = (target: Element) => void observers.get(this)?.targets.delete(target)
          disconnect = () => void observers.delete(this)
        }
      : undefined,
  )
  override(window, 'requestAnimationFrame', (cb: FrameRequestCallback) => {
    state.scheduled += 1
    lastFrame = cb
    frames.set(nextId, cb)
    return nextId++
  })
  override(window, 'cancelAnimationFrame', (id: number) => {
    if (frames.delete(id)) state.cancelled += 1
  })
  return {
    state,
    frames,
    set: (w: number, h: number) => Object.assign(state, { width: w, scrollHeight: h }),
    notify: (target: Element, w = state.width, h = 48, contentW = w) => {
      const box = [{ inlineSize: w, blockSize: h }]
      const entry: ResizeObserverEntry = {
        target,
        contentRect: rect(contentW, h),
        borderBoxSize: box,
        contentBoxSize: [{ inlineSize: contentW, blockSize: h }],
        devicePixelContentBoxSize: box,
      }
      act(() => {
        for (const [instance, record] of Array.from(observers.entries())) {
          if (record.targets.has(target)) record.cb([entry], instance)
        }
      })
    },
    flush: () => {
      const pending = Array.from(frames.values())
      frames.clear()
      act(() => pending.forEach((cb) => cb(16)))
    },
    runLast: () => act(() => void lastFrame?.(16)),
  }
}

describe('ChatInput', () => {
  it('preserves an overlong draft and counts characters the same way as the API', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<ChatInput onSubmit={onSubmit} isLoading={false} />)
    const input = screen.getByRole('textbox')
    const limit = '🚲'.repeat(2000)
    fireEvent.change(input, { target: { value: limit + 'x' } })
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAccessibleDescription('Remove 1 more character to send.')
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toHaveValue(limit + 'x')
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '  ' + limit + '  ' } })
    expect(input).toHaveAttribute('aria-invalid', 'false')
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    expect(onSubmit).toHaveBeenCalledWith(limit)
  })

  it('calls onSubmit with the trimmed question on button click', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<ChatInput onSubmit={onSubmit} isLoading={false} />)
    const textarea = screen.getByRole('textbox')
    await user.type(textarea, '  my question  ')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    expect(onSubmit).toHaveBeenCalledWith('my question')
  })

  it('clears the input after submit', async () => {
    const user = userEvent.setup()
    render(<ChatInput onSubmit={vi.fn()} isLoading={false} />)
    const textarea = screen.getByRole('textbox')
    await user.type(textarea, 'test question')
    await user.click(screen.getByRole('button'))
    expect(textarea).toHaveValue('')
  })

  it('does not submit an empty or whitespace-only question', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<ChatInput onSubmit={onSubmit} isLoading={false} />)
    const textarea = screen.getByRole('textbox')
    const button = screen.getByRole('button', { name: /^ask$/i })

    expect(button).toBeDisabled()
    await user.click(button)
    expect(onSubmit).not.toHaveBeenCalled()

    await user.type(textarea, '   \n\t  ')
    expect(button).toBeDisabled()
    fireEvent.keyDown(textarea, { key: 'Enter' })
    fireEvent.submit(textarea.closest('form')!)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('submits on Enter and preserves Shift+Enter for newlines', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<ChatInput onSubmit={onSubmit} isLoading={false} />)
    const textarea = screen.getByRole('textbox')

    await user.type(textarea, 'first line{Shift>}{Enter}{/Shift}second line')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(textarea).toHaveValue('first line\nsecond line')

    await user.keyboard('{Enter}')
    expect(onSubmit).toHaveBeenCalledOnce()
    expect(onSubmit).toHaveBeenCalledWith('first line\nsecond line')
    expect(textarea).toHaveValue('')
  })

  it('does not submit on Enter during IME composition', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<ChatInput onSubmit={onSubmit} isLoading={false} />)
    const textarea = screen.getByRole('textbox')

    await user.type(textarea, '歩数')

    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true })
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 })
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.compositionStart(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.compositionEnd(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledOnce()
    expect(onSubmit).toHaveBeenCalledWith('歩数')
  })

  it('disables input and button when loading and allows clicking Cancel', async () => {
    const onCancel = vi.fn()
    const user = userEvent.setup()
    render(<ChatInput onSubmit={vi.fn()} onCancel={onCancel} isLoading={true} />)
    expect(screen.getByRole('textbox')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Thinking…' })).toBeDisabled()

    const cancelButton = screen.getByRole('button', { name: 'Cancel' })
    expect(cancelButton).toBeEnabled()
    await user.click(cancelButton)
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('shows Thinking… text on the button when loading', () => {
    render(<ChatInput onSubmit={vi.fn()} isLoading={true} />)
    expect(screen.getByRole('button', { name: 'Thinking…' })).toHaveTextContent('Thinking…')
  })

  it('cancels a loading request with Escape on the textbox without firing twice', () => {
    const onCancel = vi.fn()
    render(<ChatInput onSubmit={vi.fn()} onCancel={onCancel} isLoading={true} />)
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('cancels a loading request with Escape even when the disabled textbox cannot hold focus', async () => {
    const onCancel = vi.fn()
    const user = userEvent.setup()
    render(<ChatInput onSubmit={vi.fn()} onCancel={onCancel} isLoading={true} />)
    await user.keyboard('{Escape}')
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('does not call onCancel on Escape when not loading', async () => {
    const onCancel = vi.fn()
    const user = userEvent.setup()
    render(<ChatInput onSubmit={vi.fn()} onCancel={onCancel} isLoading={false} />)
    await user.keyboard('{Escape}')
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('keeps accessible hints and wrapping controls across idle, over-limit, and loading states', () => {
    const { container, rerender } = render(
      <ChatInput onSubmit={vi.fn()} onCancel={vi.fn()} isLoading={false} />,
    )
    const form = container.querySelector('form')
    expect(form).toHaveClass('w-full', 'min-w-0')
    expect(form?.querySelector('.tti-composer-surface')).toHaveClass(
      'min-w-0',
      'rounded-[14px]',
      'border',
      'bg-white',
    )

    const textarea = screen.getByRole('textbox', {
      name: 'Ask a question about your health data',
    })
    expect(textarea).toHaveAttribute('placeholder', 'Ask about your health data…')
    expect(textarea).toHaveAccessibleDescription('Enter to send · Shift+Enter for a new line')
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled()

    rerender(<ChatInput onSubmit={vi.fn()} onCancel={vi.fn()} isLoading={false} isFollowUp />)
    expect(textarea).toHaveAttribute('placeholder', 'Ask a follow-up…')
    expect(textarea).toHaveAccessibleName('Ask a question about your health data')
    expect(textarea).toHaveAccessibleDescription('Enter to send · Shift+Enter for a new line')

    rerender(
      <ChatInput onSubmit={vi.fn()} onCancel={vi.fn()} isLoading={false} isFollowUp={false} />,
    )
    expect(textarea).toHaveAttribute('placeholder', 'Ask about your health data…')

    fireEvent.change(textarea, { target: { value: 'a'.repeat(2001) } })
    expect(textarea).toHaveAccessibleDescription('Remove 1 more character to send.')
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled()

    fireEvent.change(textarea, { target: { value: '' } })
    rerender(<ChatInput onSubmit={vi.fn()} onCancel={vi.fn()} isLoading={true} />)
    expect(textarea).toHaveAccessibleDescription('Press Esc or Cancel to stop')
    const cancelButton = screen.getByRole('button', { name: 'Cancel' })
    expect(cancelButton.parentElement).toHaveClass('flex-wrap', 'min-w-0')

    for (const svg of container.querySelectorAll('svg')) {
      expect(svg).toHaveAttribute('aria-hidden', 'true')
    }
  })

  it('shows follow-up options only while empty, describes Tab access, and inserts editable text', async () => {
    const [onSubmit, onDraftChange, onReveal] = [vi.fn(), vi.fn(), vi.fn()]
    const user = userEvent.setup()
    render(
      <ChatInput
        onSubmit={onSubmit}
        onDraftChange={onDraftChange}
        onSuggestionsReveal={onReveal}
        isLoading={false}
        followupSuggestions={['Only runs', 'Only rides']}
      />,
    )
    const textarea = screen.getByRole('textbox', {
      name: 'Ask a question about your health data',
    }) as HTMLTextAreaElement
    expect(textarea).toHaveAttribute('placeholder', 'Ask about your health data…')
    const buttons = within(
      screen.getByRole('group', { name: 'Follow-up suggestions' }),
    ).getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual(['Only runs', 'Only rides'])
    expect(buttons.every((b) => !b.querySelector('svg'))).toBe(true)
    expect(textarea).toHaveAccessibleDescription(/Press Tab to choose an editable follow-up draft/)

    await user.type(textarea, ' ')
    expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).toBeNull()
    expect(textarea).toHaveValue(' ')
    onReveal.mockClear()
    await user.clear(textarea)
    expect(onReveal).toHaveBeenCalledTimes(1)

    fireEvent.compositionStart(textarea)
    expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).toBeNull()
    fireEvent.compositionEnd(textarea)
    await user.tab()
    expect(screen.getByRole('button', { name: 'Only runs' })).toHaveFocus()
    await user.tab()
    await user.keyboard('{Enter}')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onDraftChange).toHaveBeenCalledWith('Only rides')
    expect(textarea).toHaveValue('Only rides')
    expect(textarea).toHaveFocus()
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([10, 10])
    await user.keyboard(' in May{Enter}')
    expect(onSubmit).toHaveBeenCalledWith('Only rides in May')
  })

  it.each([
    ['loading', { isLoading: true }],
    ['removing', { isLoading: false, isRemoving: true }],
    ['whitespace initialDraft', { isLoading: false, initialDraft: ' ' }],
  ])('hides follow-up options when %s', (_, props) => {
    render(<ChatInput onSubmit={vi.fn()} followupSuggestions={['By week']} {...props} />)
    expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).toBeNull()
  })

  it('keeps the draft editable while blocking submission when submitDisabledReason is set', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    const reason = 'Import Apple Health data in Settings to ask questions.'
    const { rerender } = render(
      <ChatInput
        initialDraft={'  Show my\n  last run  '}
        onSubmit={onSubmit}
        isLoading={false}
        submitDisabledReason={reason}
      />,
    )
    const textarea = screen.getByRole('textbox', {
      name: 'Ask a question about your health data',
    })
    const askButton = screen.getByRole('button', { name: 'Ask' })

    expect(textarea).toBeEnabled()
    expect(textarea).toHaveValue('  Show my\n  last run  ')
    expect(textarea).toHaveAccessibleDescription(reason)
    expect(askButton).toBeDisabled()

    await user.type(textarea, '!')
    expect(textarea).toHaveValue('  Show my\n  last run  !')
    fireEvent.keyDown(textarea, { key: 'Enter' })
    fireEvent.submit(textarea.closest('form')!)
    expect(onSubmit).not.toHaveBeenCalled()

    rerender(
      <ChatInput
        initialDraft={'  Show my\n  last run  '}
        onSubmit={onSubmit}
        isLoading={false}
        submitDisabledReason={null}
      />,
    )
    expect(askButton).toBeEnabled()
    await user.click(askButton)
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('Show my\n  last run  !')
  })

  it('grows a prepared draft up to eight rows and leaves ordinary drafts at two', () => {
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    let scrollHeight = 96
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => scrollHeight)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(48)
    const draft = 'Compare steps from 2026-06-04 to 2026-06-10 vs 2026-05-28 to 2026-06-03'
    const props = { initialDraft: draft, onSubmit: vi.fn(), isLoading: false }
    const { rerender } = render(<ChatInput {...props} />)
    const input = screen.getByRole('textbox')
    expect(input.style.height).toBe('')

    rerender(<ChatInput {...props} fitDraft />)
    expect(input.style.height).toBe('96px')
    scrollHeight = 500
    fireEvent.change(input, { target: { value: `${draft} and more` } })
    expect(input.style.height).toBe('192px')
    rerender(<ChatInput {...props} />)
    expect(input.style.height).toBe('')
    fireEvent.change(input, { target: { value: draft } })
    expect(input.style.height).toBe('')
  })

  it('refits fitDraft on width changes via one deferred frame and preserves editor state', () => {
    const env = setupResizeEnv(300, 96)
    const draft = 'Compare steps from 2026-06-04 to 2026-06-10 vs 2026-05-28 to 2026-06-03'
    const onDraftChange = vi.fn()
    const onDraftRefit = vi.fn()
    const onSubmit = vi.fn()
    const props = { initialDraft: draft, onDraftChange, onDraftRefit, onSubmit, isLoading: false }
    render(<ChatInput {...props} fitDraft />)
    const input = screen.getByRole('textbox')
    if (!(input instanceof HTMLTextAreaElement)) throw new Error('Expected textarea')
    expect(input.style.height).toBe('96px')
    expect(onDraftRefit).not.toHaveBeenCalled()
    input.focus()
    input.setSelectionRange(8, 16)
    Object.assign(env.state, { reads: 0, scheduled: 0 })

    // Narrowing defers writes, coalesces bursts, grows, notifies once, then caps at eight rows.
    env.set(240, 144)
    env.notify(input)
    expect(input.style.height).toBe('96px')
    expect(onDraftRefit).not.toHaveBeenCalled()
    expect(env.state).toMatchObject({ reads: 0, scheduled: 1 })
    env.set(220, 144)
    env.notify(input)
    expect(env.state.scheduled).toBe(1)
    env.flush()
    expect(input.style.height).toBe('144px')
    expect(env.state.reads).toBe(1)
    expect(onDraftRefit).toHaveBeenCalledTimes(1)
    env.set(150, 260)
    env.notify(input)
    env.flush()
    expect(input.style.height).toBe('192px')
    expect(onDraftRefit).toHaveBeenCalledTimes(2)

    // Further narrowing while already capped does not notify refit growth again.
    env.set(120, 320)
    env.notify(input)
    env.flush()
    expect(input.style.height).toBe('192px')
    expect(onDraftRefit).toHaveBeenCalledTimes(2)

    // Height-only, scrollbar-only, and subpixel notifications schedule no refit.
    Object.assign(env.state, { reads: 0, scheduled: 0 })
    env.notify(input, 120, 144, 105)
    env.notify(input, 120.4, 192, 105)
    expect(env.state).toMatchObject({ reads: 0, scheduled: 0 })

    // Widening clears stale height without disturbing draft, focus, caret, or callbacks.
    env.set(600, 48)
    env.notify(input)
    expect(input.style.height).toBe('192px')
    env.flush()
    expect(input.style.height).toBe('')
    expect(input).toHaveValue(draft)
    expect(input).toHaveFocus()
    expect([input.selectionStart, input.selectionEnd]).toEqual([8, 16])
    expect(onDraftRefit).toHaveBeenCalledTimes(2)
    expect(onDraftChange).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps edits synchronous and cancels queued refits across cleanup paths', () => {
    const env = setupResizeEnv(300, 96)
    const draft = 'Compare steps from 2026-06-04 to 2026-06-10 vs 2026-05-28 to 2026-06-03'
    const firstRef = createRef<HTMLTextAreaElement>()
    const secondRef = createRef<HTMLTextAreaElement>()
    const onDraftRefit = vi.fn()
    const base = { initialDraft: draft, onSubmit: vi.fn(), onDraftRefit, isLoading: false }
    const { rerender, unmount } = render(<ChatInput {...base} inputRef={firstRef} fitDraft />)
    const input = screen.getByRole('textbox')
    expect(env.state.observes).toBe(1)

    Object.assign(env.state, { reads: 0, scheduled: 0 })
    env.set(300, 144)
    fireEvent.change(input, { target: { value: `${draft} updated` } })
    fireEvent.change(input, { target: { value: `${draft} updated twice` } })
    expect(input.style.height).toBe('144px')
    expect(env.state).toMatchObject({ reads: 2, scheduled: 0, observes: 1 })
    expect(onDraftRefit).not.toHaveBeenCalled()
    rerender(<ChatInput {...base} onDraftRefit={vi.fn()} inputRef={firstRef} fitDraft />)
    expect(env.state.observes).toBe(1)
    env.notify(input, 300, 144)
    expect(env.state.scheduled).toBe(0)

    env.set(180, 192)
    env.notify(input)
    expect(env.frames.size).toBe(1)
    rerender(<ChatInput {...base} inputRef={secondRef} fitDraft />)
    expect(env.frames.size).toBe(0)
    expect(env.state.cancelled).toBe(1)

    env.set(600, 48)
    env.notify(input)
    rerender(<ChatInput {...base} inputRef={secondRef} />)
    expect(env.frames.size).toBe(0)
    expect(env.state.cancelled).toBe(2)
    expect(input.style.height).toBe('')

    rerender(<ChatInput {...base} inputRef={secondRef} fitDraft />)
    env.set(220, 144)
    env.notify(input)
    unmount()
    expect(env.frames.size).toBe(0)
    expect(env.state.cancelled).toBe(3)
    env.state.reads = 0
    env.runLast()
    expect(env.state.reads).toBe(0)
    expect(onDraftRefit).not.toHaveBeenCalled()
  })

  it('falls back to coalesced window resize when ResizeObserver is unavailable', () => {
    const env = setupResizeEnv(300, 120, false)
    const { unmount } = render(
      <ChatInput initialDraft="Compare steps" onSubmit={vi.fn()} isLoading={false} fitDraft />,
    )
    const input = screen.getByRole('textbox')
    const fireResize = () => act(() => void window.dispatchEvent(new Event('resize')))
    env.state.scheduled = 0
    fireResize()
    expect(env.state.scheduled).toBe(0)
    env.set(420, 96)
    fireResize()
    env.set(600, 48)
    fireResize()
    expect(env.state.scheduled).toBe(1)
    expect(input.style.height).toBe('120px')
    env.flush()
    expect(input.style.height).toBe('')
    env.set(180, 192)
    fireResize()
    unmount()
    expect(env.frames.size).toBe(0)
    expect(env.state.cancelled).toBe(1)
  })

  it('fills only an empty composer via fillEmptyDraftRef, places caret at end, and refuses occupied, uncommitted DOM, or composing fields', async () => {
    const onSubmit = vi.fn()
    const onDraftChange = vi.fn()
    const fillRef = { current: null as ((draft: string) => boolean) | null }
    const user = userEvent.setup()

    const tryFill = (draft: string) => {
      let result: boolean | undefined
      act(() => {
        result = fillRef.current?.(draft)
      })
      return result
    }

    const { rerender } = render(
      <ChatInput
        fillEmptyDraftRef={fillRef}
        onDraftChange={onDraftChange}
        onSubmit={onSubmit}
        isLoading={false}
      />,
    )
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    const originalNode = textarea

    // Uncommitted DOM value refusal
    textarea.value = ' '
    expect(tryFill('Compare steps')).toBe(false)
    expect(onDraftChange).not.toHaveBeenCalled()
    expect(textarea.value).toBe(' ')
    textarea.value = ''

    // IME composition refusal
    fireEvent.compositionStart(textarea)
    expect(tryFill('Compare steps')).toBe(false)
    expect(onDraftChange).not.toHaveBeenCalled()
    fireEvent.compositionEnd(textarea)

    // Blocked refusal
    rerender(
      <ChatInput
        fillEmptyDraftRef={fillRef}
        onDraftChange={onDraftChange}
        onSubmit={onSubmit}
        isLoading={false}
        submitDisabledReason="No active import"
      />,
    )
    expect(tryFill('Compare steps')).toBe(false)
    rerender(
      <ChatInput
        fillEmptyDraftRef={fillRef}
        onDraftChange={onDraftChange}
        onSubmit={onSubmit}
        isLoading={false}
      />,
    )

    // Multiline empty fill keeps DOM node, focuses, and leaves caret at end
    const multiline = 'Compare steps this week\nfor walking'
    expect(tryFill(multiline)).toBe(true)
    expect(screen.getByRole('textbox')).toBe(originalNode)
    expect(textarea).toHaveFocus()
    expect(textarea).toHaveValue(multiline)
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([
      multiline.length,
      multiline.length,
    ])
    expect(onDraftChange).toHaveBeenCalledWith(multiline)

    // Occupied refusal
    onDraftChange.mockClear()
    expect(tryFill('Other question')).toBe(false)
    expect(onDraftChange).not.toHaveBeenCalled()
    expect(textarea).toHaveValue(multiline)

    // Held Enter (repeat: true) does not submit or clear; Shift+Enter adds newline; true Enter submits
    const repeatEvent = fireEvent.keyDown(textarea, { key: 'Enter', repeat: true })
    expect(repeatEvent).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(textarea).toHaveValue(multiline)

    await user.keyboard('{Shift>}{Enter}{/Shift}vs last week')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(textarea).toHaveValue(`${multiline}\nvs last week`)

    await user.keyboard('{Enter}')
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(`${multiline}\nvs last week`)
    expect(textarea).toHaveValue('')
  })

  it('exposes 44px composer targets and enabled pressed-state hooks on Ask', () => {
    const { rerender } = render(
      <ChatInput
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        isLoading={false}
        followupSuggestions={['Only runs']}
      />,
    )

    const askButton = screen.getByRole('button', { name: 'Ask' })
    expect(askButton).toBeDisabled()
    expect(askButton).toHaveClass('tti-ask-button', 'min-h-11', 'active:enabled:bg-[#083831]')
    expect(askButton.querySelector('.tti-ask-arrow')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByRole('button', { name: 'Only runs' })).toHaveClass('min-h-11')

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Show my last run' } })
    expect(askButton).toBeEnabled()

    rerender(<ChatInput onSubmit={vi.fn()} onCancel={vi.fn()} isLoading={true} />)
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveClass('min-h-11')
  })
})
