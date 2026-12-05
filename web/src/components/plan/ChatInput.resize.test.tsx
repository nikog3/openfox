// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatInput } from './ChatInput'

const { currentSessionMock } = vi.hoisted(() => ({
  currentSessionMock: { id: 's1', workdir: '/tmp', projectId: 'p1', messageCount: 0 },
}))

vi.mock('../../lib/api', () => ({
  authFetch: vi.fn(() => Promise.resolve({ ok: true })),
}))

vi.mock('../../stores/session', () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({
      currentSession: currentSessionMock,
      panes: {},
      focusedSessionId: null,
      stopGeneration: vi.fn(),
      cancelQueued: vi.fn(),
      queuedMessages: [],
      restoredInput: null,
      clearRestoredInput: vi.fn(),
    }),
  useIsRunning: () => false,
  useQueuedMessages: () => [],
}))

vi.mock('../../hooks/useScrolledSend', () => ({
  useScrolledSend: () => ({ sendMessage: vi.fn(), launchWorkflow: vi.fn() }),
}))

vi.mock('../../hooks/useEffortGateContext', () => ({
  useEffortGateContext: () => ({
    sessionId: 's1',
    currentEffort: undefined,
    warmCache: false,
    gate: { requestEffortSwitch: vi.fn() },
  }),
  useEffortGatedAgentSwitch: () => vi.fn(),
}))

vi.mock('../../components/plan/EffortChangeGate', () => ({
  EffortChangeGateProvider: (props: { children?: unknown }) => <>{props.children}</>,
  useEffortChangeGate: () => ({ requestEffortSwitch: vi.fn() }),
}))

vi.mock('../../hooks/useSetting', () => ({
  useSetting: (_key: string, fallback = '') => ({ value: fallback, loading: false }),
}))

const SCROLL_HEIGHT_DESC = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'scrollHeight')

let mockScrollHeight = 0

beforeEach(() => {
  mockScrollHeight = 0
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get() {
      return mockScrollHeight
    },
  })
})

afterEach(() => {
  if (SCROLL_HEIGHT_DESC) {
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', SCROLL_HEIGHT_DESC)
  }
  cleanup()
  vi.clearAllMocks()
})

function chatProps(input: string) {
  return {
    input,
    setInput: vi.fn(),
    attachments: [] as never[],
    setAttachments: vi.fn(),
    dragOver: false,
    setDragOver: vi.fn(),
    errorMessage: null,
    setErrorMessage: vi.fn(),
    scrollToBottom: vi.fn(),
    sessionId: 's1',
    showHistory: false,
    history: [] as never[],
    selectedIndex: 0,
    openHistory: vi.fn(),
    closeHistory: vi.fn(),
    navigateUp: vi.fn(),
    navigateDown: vi.fn(),
    selectCurrent: vi.fn(),
    isAutoScrollActive: true,
    setAutoScroll: vi.fn(),
    onOpenMessageSearch: vi.fn(),
    onOpenCommandsModal: vi.fn(),
    onOpenWorkflowsModal: vi.fn(),
    onSelectWorkflow: vi.fn(),
    onSelectWorkflowWithSubGroup: vi.fn(),
    onSendCommand: vi.fn(),
    clearInput: vi.fn(),
  }
}

function renderChatInput(input = '') {
  return render(<ChatInput {...chatProps(input)} />)
}

// Records every assignment to the textarea's style.height so tests can assert
// whether the composer collapsed to 'auto' in between (layout churn while typing).
function trackHeightWrites(textarea: HTMLTextAreaElement): string[] {
  const writes: string[] = []
  const originalSetProperty = textarea.style.setProperty
  textarea.style.setProperty = function (property: string, value: string, priority?: string) {
    if (property === 'height') {
      writes.push(value)
    }
    return originalSetProperty.call(this, property, value, priority)
  }
  return writes
}

describe('ChatInput auto-resize', () => {
  it('keeps an empty textarea compact even when the placeholder wraps tall (narrow layout)', () => {
    // Simulate a narrow page: an empty textarea whose wrapped placeholder reports a
    // large scrollHeight (previously inflated the box up to the 200px cap on first draw).
    mockScrollHeight = 190
    renderChatInput('')

    const textarea = screen.getByTestId<HTMLTextAreaElement>('chat-input-textarea')
    expect(textarea.style.height).toBe('24px')
  })

  it('grows to the content height once there is real input', () => {
    mockScrollHeight = 176
    renderChatInput('line one\nline two\nline three')

    const textarea = screen.getByTestId<HTMLTextAreaElement>('chat-input-textarea')
    expect(textarea.style.height).toBe('176px')
  })

  it('caps the height at 200px for very tall content', () => {
    mockScrollHeight = 460
    renderChatInput('a\n'.repeat(30))

    const textarea = screen.getByTestId<HTMLTextAreaElement>('chat-input-textarea')
    expect(textarea.style.height).toBe('200px')
  })

  it('growing while typing does not collapse to auto (no layout churn per keystroke)', () => {
    mockScrollHeight = 184
    const { rerender } = renderChatInput('line one\nline two')
    const textarea = screen.getByTestId<HTMLTextAreaElement>('chat-input-textarea')
    const writes = trackHeightWrites(textarea)

    rerender(<ChatInput {...chatProps('line one\nline two\nline three')} />)

    expect(writes).not.toContain('auto')
    expect(writes.at(-1)).toBe('184px')
  })

  it('collapses to auto before measuring when content shrinks', () => {
    mockScrollHeight = 124
    const { rerender } = renderChatInput('line one\nline two\nline three')
    const textarea = screen.getByTestId<HTMLTextAreaElement>('chat-input-textarea')
    const writes = trackHeightWrites(textarea)

    rerender(<ChatInput {...chatProps('line one')} />)

    expect(writes).toContain('auto')
    expect(writes.at(-1)).toBe('124px')
  })
})

describe('ChatInput attachments overflow', () => {
  it('caps and scrolls the attachments zone so the composer stays visible with many photos', () => {
    const attachments = Array.from({ length: 20 }, (_, i) => ({
      id: `a${i}`,
      filename: `photo-${i}.jpg`,
      mimeType: 'image/jpeg',
      size: 1024,
      data: 'data:image/jpeg;base64,',
    })) as never[]
    render(<ChatInput {...chatProps('')} attachments={attachments} />)

    const zone = screen.getByTestId('chat-attachments')
    expect(zone.className).toContain('max-h-44')
    expect(zone.className).toContain('overflow-y-auto')

    expect(screen.getByTestId('chat-composer-row').className).toContain('shrink-0')
    expect(screen.getByTestId('chat-composer-toolbar').className).toContain('shrink-0')
  })

  it('pads the scroll zone so the overlay close buttons are not clipped at the edges', () => {
    const attachments = Array.from({ length: 2 }, (_, i) => ({
      id: `a${i}`,
      filename: `photo-${i}.jpg`,
      mimeType: 'image/jpeg',
      size: 1024,
      data: 'data:image/jpeg;base64,',
    })) as never[]
    render(<ChatInput {...chatProps('')} attachments={attachments} />)

    // CloseButton sits at -top-2/-right-2, 8px outside the card; the scroll
    // zone must reserve that space or the first-row buttons get cut in half.
    const zone = screen.getByTestId('chat-attachments')
    expect(zone.className).toContain('pt-2')
    expect(zone.className).toContain('pr-2')
  })
})
