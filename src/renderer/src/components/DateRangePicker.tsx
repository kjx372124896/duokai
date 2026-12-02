import { useEffect, useId, useRef, useState } from 'react'
import type { ReportDateRange } from '../../../shared/reports'

interface Props {
  value: ReportDateRange
  max: string
  disabled?: boolean
  onChange: (value: ReportDateRange) => void
}

function shiftDate(value: string, days: number): string {
  const date = new Date(value + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function shiftMonth(value: string, months: number): string {
  const date = new Date(value.slice(0, 7) + '-01T00:00:00Z')
  date.setUTCMonth(date.getUTCMonth() + months)
  return date.toISOString().slice(0, 10)
}

function chineseDate(value: string): string {
  return value.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$1年$2月$3日')
}

function firstMonth(startDate: string, max: string): string {
  return startDate.slice(0, 7) === max.slice(0, 7)
    ? shiftMonth(max, -1)
    : startDate.slice(0, 7) + '-01'
}

export default function DateRangePicker({
  value,
  max,
  disabled,
  onChange
}: Props): React.JSX.Element {
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value)
  const [pickingEnd, setPickingEnd] = useState(false)
  const [hovered, setHovered] = useState('')
  const [month, setMonth] = useState(() => firstMonth(value.startDate, max))

  if (disabled && open) setOpen(false)

  function close(): void {
    setOpen(false)
    trigger.current?.focus()
  }

  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent): void => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    root.current?.querySelector<HTMLButtonElement>('.date-range-shortcuts button')?.focus()
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  function select(date: string): void {
    if (!pickingEnd || date < draft.startDate) {
      setDraft({ startDate: date, endDate: '' })
      setPickingEnd(true)
    } else {
      setDraft({ startDate: draft.startDate, endDate: date })
      setPickingEnd(false)
    }
    setHovered('')
  }

  function shortcut(startDate: string): void {
    setDraft({ startDate, endDate: max })
    setMonth(firstMonth(startDate, max))
    setPickingEnd(false)
    setHovered('')
  }

  return (
    <div className="date-range-field" ref={root}>
      <label id={id + '-label'} htmlFor={id}>
        报表日期范围 · 北京时间
      </label>
      <button
        id={id}
        ref={trigger}
        className="date-range-trigger"
        type="button"
        aria-labelledby={id + '-label ' + id + '-value'}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id + '-dialog' : undefined}
        disabled={disabled}
        onClick={() => {
          if (open) return close()
          setDraft(value)
          setMonth(firstMonth(value.startDate, max))
          setPickingEnd(false)
          setHovered('')
          setOpen(true)
        }}
      >
        <span id={id + '-value'}>
          {chineseDate(value.startDate)} <span className="date-range-separator">至</span>{' '}
          {chineseDate(value.endDate)}
        </span>
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          aria-hidden="true"
        >
          <rect x="3" y="5" width="18" height="16" rx="2" />
          <path d="M16 3v4M8 3v4M3 11h18" />
        </svg>
      </button>
      {open && !disabled ? (
        <div
          id={id + '-dialog'}
          className="date-range-popover"
          role="dialog"
          aria-modal="true"
          aria-label="选择报表起止日期"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              close()
            }
            if (event.key === 'Tab') {
              const buttons =
                event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
              const first = buttons[0]
              const last = buttons[buttons.length - 1]
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault()
                last?.focus()
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault()
                first?.focus()
              }
            }
          }}
        >
          <div className="date-range-shortcuts">
            <button type="button" onClick={() => shortcut(max)}>
              昨天
            </button>
            <button type="button" onClick={() => shortcut(shiftDate(max, -6))}>
              最近7天
            </button>
            <button type="button" onClick={() => shortcut(shiftDate(max, -29))}>
              最近30天
            </button>
          </div>
          <div className="date-range-months">
            {[month, shiftMonth(month, 1)].map((visibleMonth, index) => {
              const first = new Date(visibleMonth + 'T00:00:00Z')
              const offset = (first.getUTCDay() + 6) % 7
              const count = new Date(
                Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)
              ).getUTCDate()
              const previewEnd = pickingEnd && hovered >= draft.startDate ? hovered : draft.endDate
              return (
                <div className="date-range-month" key={visibleMonth}>
                  <div className="date-range-month-heading">
                    {index === 0 ? (
                      <button
                        type="button"
                        aria-label="上个月"
                        onClick={() => setMonth(shiftMonth(month, -1))}
                      >
                        ‹
                      </button>
                    ) : (
                      <span />
                    )}
                    <strong>
                      {first.getUTCFullYear()}年{first.getUTCMonth() + 1}月
                    </strong>
                    {index === 1 ? (
                      <button
                        type="button"
                        aria-label="下个月"
                        disabled={shiftMonth(month, 2) > max}
                        onClick={() => setMonth(shiftMonth(month, 1))}
                      >
                        ›
                      </button>
                    ) : (
                      <span />
                    )}
                  </div>
                  <div className="date-range-grid" onMouseLeave={() => setHovered('')}>
                    {['一', '二', '三', '四', '五', '六', '日'].map((day) => (
                      <span className="date-range-weekday" key={day}>
                        {day}
                      </span>
                    ))}
                    {Array.from({ length: offset }, (_, day) => (
                      <span key={'blank-' + day} />
                    ))}
                    {Array.from({ length: count }, (_, day) => {
                      const date = visibleMonth.slice(0, 8) + String(day + 1).padStart(2, '0')
                      const endpoint = date === draft.startDate || date === draft.endDate
                      const inRange = date > draft.startDate && date < previewEnd
                      return (
                        <button
                          key={date}
                          type="button"
                          aria-label={chineseDate(date)}
                          aria-pressed={endpoint || inRange}
                          disabled={date > max}
                          className={
                            (endpoint ? 'is-endpoint ' : '') + (inRange ? 'is-in-range' : '')
                          }
                          onMouseEnter={() => setHovered(date)}
                          onClick={() => select(date)}
                        >
                          {day + 1}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
          <div className="date-range-footer">
            <span aria-live="polite">
              {pickingEnd ? '请选择结束日期' : '请选择开始日期，再选择结束日期'}
              <small>可选至 {chineseDate(max)}</small>
            </span>
            <button className="secondary-button" type="button" onClick={close}>
              取消
            </button>
            <button
              className="primary-button"
              type="button"
              disabled={!draft.startDate || !draft.endDate}
              onClick={() => {
                onChange(draft)
                close()
              }}
            >
              确定
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
