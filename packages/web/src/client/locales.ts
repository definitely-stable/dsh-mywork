/**
 * Panel dictionaries (B-29): a closed key set in Russian and English.
 *
 * The platform's locale service owns the active language; this module only
 * supplies the words. `zh` is answered with the English dictionary, because the
 * platform ships `zh` and `en` and a missing language must not blank the
 * panel. A key outside the dictionary is a compile error, and at runtime it is
 * rendered as the key itself — visibly wrong rather than silently empty.
 * @module
 */

import type { NeedsAttentionReason, TaskState } from '@dsh-mywork/contracts'
import type { BoardLane } from './board/lanes.ts'

/** Locale namespace the dictionaries are registered under. */
export const NS = 'dsh-mywork.web'

/** One dictionary: every key the panel renders. */
export interface Dictionary {
  readonly 'entry.label': string
  readonly 'board.title': string
  readonly 'board.subtitle': string
  readonly 'status.live': string
  readonly 'status.connecting': string
  readonly 'status.reconnecting': string
  readonly 'status.offline': string
  readonly 'status.revision': string
  readonly 'status.updated': string
  readonly 'flow.label': string
  readonly 'flow.total': string
  readonly 'flow.exits': string
  readonly 'lane.empty': string
  readonly 'lane.stale': string
  readonly 'lane.count': string
  readonly 'lane.focus': string
  readonly 'lane.unfocus': string
  readonly 'card.attempts': string
  readonly 'card.priority': string
  readonly 'card.role': string
  readonly 'card.holder': string
  readonly 'card.waiting': string
  readonly 'card.dependsOn': string
  readonly 'card.finished': string
  readonly 'details.state': string
  readonly 'details.holder': string
  readonly 'details.attempt': string
  readonly 'details.epic': string
  readonly 'card.expand': string
  readonly 'card.collapse': string
  readonly 'banner.degraded.title': string
  readonly 'banner.degraded.body': string
  readonly 'banner.degraded.never': string
  readonly 'banner.partial.body': string
  readonly 'banner.reconcile.body': string
  readonly 'banner.recovery.title': string
  readonly 'banner.recovery.body': string
  readonly 'banner.paused.title': string
  readonly 'banner.paused.body': string
  readonly 'banner.retry': string
  readonly 'state.loading': string
  readonly 'state.unavailable.title': string
  readonly 'state.unavailable.body': string
  readonly 'state.offline.title': string
  readonly 'state.offline.body': string
  readonly 'state.empty.title': string
  readonly 'state.empty.body': string
  readonly 'time.now': string
  readonly 'time.minutes': string
  readonly 'time.hours': string
  readonly 'time.days': string
}

/** Every dictionary key. */
export type DictionaryKey = keyof Dictionary

type LaneWords = Readonly<Record<`lane.${BoardLane}`, string>>
type LaneHints = Readonly<Record<`lane.${BoardLane}.hint`, string>>
type StateWords = Readonly<Record<`state.${TaskState}`, string>>
type AttentionWords = Readonly<Record<`attention.${NeedsAttentionReason}`, string>>

/** The full word set of one language. */
export type Words = Dictionary & LaneWords & LaneHints & StateWords & AttentionWords

/** Any key of {@link Words}. */
export type WordKey = keyof Words

const en: Words = {
  'entry.label': 'My Work',
  'board.title': 'My Work',
  'board.subtitle': 'Where every task stands, straight from the task graph',
  'status.live': 'Live',
  'status.connecting': 'Connecting',
  'status.reconnecting': 'Reconnecting',
  'status.offline': 'Not reachable',
  'status.revision': 'Revision {n}',
  'status.updated': 'Updated {t}',
  'flow.label': 'Task flow',
  'flow.total': '{n} tasks',
  'flow.exits': 'Off the flow',
  'lane.empty': 'Nothing here',
  'lane.stale': 'As of the snapshot',
  'lane.count': '{n} in {lane}',
  'lane.focus': 'Show only {lane}',
  'lane.unfocus': 'Show all lanes',
  'card.attempts': '{n} attempts',
  'card.priority': 'Priority {n} of {max}',
  'card.role': 'Role',
  'card.holder': 'Held by {who}',
  'card.waiting': 'Waits on {n}',
  'card.dependsOn': 'Depends on',
  'card.finished': 'Finished {t}',
  'details.state': 'State',
  'details.holder': 'Held by',
  'details.attempt': 'Attempt',
  'details.epic': 'Epic',
  'card.expand': 'Show details',
  'card.collapse': 'Hide details',
  'banner.degraded.title': 'Showing the last snapshot',
  'banner.degraded.body': 'The task graph is not answering. Cards are as of {t} and may be out of date.',
  'banner.degraded.never': 'The task graph is not answering, and nothing has been read from it yet.',
  'banner.partial.body': 'This task graph cannot list every task. Running, reviewed and finished work is missing.',
  'banner.reconcile.body': 'MyWork and the task graph disagree. Cards are as of {t} until reconciliation finishes.',
  'banner.recovery.title': 'Recovering',
  'banner.recovery.body': 'The controller is restoring attempts after a restart.',
  'banner.paused.title': 'Admission paused',
  'banner.paused.body': 'No new attempts start until admission resumes. Running work continues.',
  'banner.retry': 'Retry now',
  'state.loading': 'Loading the board',
  'state.unavailable.title': 'No task graph connected',
  'state.unavailable.body': 'MyWork is running, but no task-graph adapter is registered for this workspace. Connect Beads and the board fills in on its own.',
  'state.offline.title': 'The board cannot reach MyWork',
  'state.offline.body': 'The controller did not answer. Check that the MyWork plugin is enabled, then retry.',
  'state.empty.title': 'No tasks yet',
  'state.empty.body': 'The task graph is connected and empty. Tasks you create in Beads appear here as they move.',
  'time.now': 'just now',
  'time.minutes': '{n} min ago',
  'time.hours': '{n} h ago',
  'time.days': '{n} d ago',
  'lane.queue': 'Queue',
  'lane.ready': 'Ready',
  'lane.active': 'In progress',
  'lane.review': 'Review',
  'lane.error': 'Needs a fix',
  'lane.done': 'Done',
  'lane.closed': 'Closed',
  'lane.queue.hint': 'Planned or waiting on another task',
  'lane.ready.hint': 'Free to start',
  'lane.active.hint': 'An agent is working on it',
  'lane.review.hint': 'Being judged or merged',
  'lane.error.hint': 'Failed, rejected or waiting for you',
  'lane.done.hint': 'Accepted and complete',
  'lane.closed.hint': 'Cancelled or replaced',
  'state.draft': 'Draft',
  'state.planned': 'Planned',
  'state.ready': 'Ready',
  'state.assigned': 'Assigned',
  'state.executing': 'Executing',
  'state.awaiting-review': 'Awaiting review',
  'state.reviewing': 'Reviewing',
  'state.approved': 'Approved',
  'state.integrating': 'Integrating',
  'state.done': 'Done',
  'state.blocked': 'Blocked',
  'state.changes-requested': 'Changes requested',
  'state.failed': 'Failed',
  'state.cancelled': 'Cancelled',
  'state.superseded': 'Superseded',
  'state.needs-attention': 'Needs attention',
  'attention.reconciliation-divergence': 'MyWork and the task graph disagree about this task',
  'attention.adapter-unavailable-with-live-attempt': 'The task graph went away while an attempt was running',
  'attention.budget-exhausted': 'The budget ran out',
  'attention.human-gate-deadline-exceeded': 'A human decision is overdue',
  'attention.retry-budget-exhausted': 'Every retry is used up',
  'attention.dependency-unresolvable-after-void': 'A dependency was voided and cannot be met',
  'attention.lease-lost-without-successor': 'The controller lost its lease and nobody took over',
  'attention.attempt-stalled': 'The attempt stopped making progress',
  'attention.claim-recovery-refused': 'An interrupted claim could not be recovered',
  'attention.attempt-recovery-refused': 'A lapsed attempt could not be settled',
}

const ru: Words = {
  'entry.label': 'Моя работа',
  'board.title': 'Моя работа',
  'board.subtitle': 'Где стоит каждая задача — прямо из графа задач',
  'status.live': 'В эфире',
  'status.connecting': 'Подключение',
  'status.reconnecting': 'Переподключение',
  'status.offline': 'Нет связи',
  'status.revision': 'Ревизия {n}',
  'status.updated': 'Обновлено {t}',
  'flow.label': 'Поток задач',
  'flow.total': 'Задач: {n}',
  'flow.exits': 'Вне потока',
  'lane.empty': 'Пусто',
  'lane.stale': 'По снимку',
  'lane.count': '{lane}: {n}',
  'lane.focus': 'Показать только «{lane}»',
  'lane.unfocus': 'Показать все полосы',
  'card.attempts': 'Попыток: {n}',
  'card.priority': 'Приоритет {n} из {max}',
  'card.role': 'Роль',
  'card.holder': 'Держит {who}',
  'card.waiting': 'Ждёт задач: {n}',
  'card.dependsOn': 'Зависит от',
  'card.finished': 'Завершена {t}',
  'details.state': 'Состояние',
  'details.holder': 'Исполнитель',
  'details.attempt': 'Попытка',
  'details.epic': 'Эпик',
  'card.expand': 'Подробнее',
  'card.collapse': 'Свернуть',
  'banner.degraded.title': 'Показан последний снимок',
  'banner.degraded.body': 'Граф задач не отвечает. Карточки — на {t} и могут устареть.',
  'banner.degraded.never': 'Граф задач не отвечает, и из него ещё ничего не прочитано.',
  'banner.partial.body': 'Этот граф задач не умеет перечислять все задачи. Выполняемые, проверяемые и завершённые не видны.',
  'banner.reconcile.body': 'MyWork и граф задач расходятся. Карточки — на {t}, пока идёт сверка.',
  'banner.recovery.title': 'Восстановление',
  'banner.recovery.body': 'Контроллер восстанавливает попытки после перезапуска.',
  'banner.paused.title': 'Приём работы приостановлен',
  'banner.paused.body': 'Новые попытки не стартуют, пока приём не возобновлён. Идущая работа продолжается.',
  'banner.retry': 'Повторить',
  'state.loading': 'Загружаю доску',
  'state.unavailable.title': 'Граф задач не подключён',
  'state.unavailable.body': 'MyWork работает, но для этого рабочего пространства не зарегистрирован адаптер графа задач. Подключите Beads — доска заполнится сама.',
  'state.offline.title': 'Доска не достучалась до MyWork',
  'state.offline.body': 'Контроллер не ответил. Проверьте, что плагин MyWork включён, и повторите.',
  'state.empty.title': 'Задач пока нет',
  'state.empty.body': 'Граф задач подключён и пуст. Задачи, созданные в Beads, появятся здесь и будут двигаться по полосам.',
  'time.now': 'только что',
  'time.minutes': '{n} мин назад',
  'time.hours': '{n} ч назад',
  'time.days': '{n} дн назад',
  'lane.queue': 'Очередь',
  'lane.ready': 'Готово к старту',
  'lane.active': 'В работе',
  'lane.review': 'Проверка',
  'lane.error': 'Нужна правка',
  'lane.done': 'Готово',
  'lane.closed': 'Закрыто',
  'lane.queue.hint': 'Запланировано или ждёт другую задачу',
  'lane.ready.hint': 'Можно начинать',
  'lane.active.hint': 'Над задачей работает агент',
  'lane.review.hint': 'Оценивается или вливается',
  'lane.error.hint': 'Упало, отклонено или ждёт вас',
  'lane.done.hint': 'Принято и завершено',
  'lane.closed.hint': 'Отменено или заменено',
  'state.draft': 'Черновик',
  'state.planned': 'Запланирована',
  'state.ready': 'Готова',
  'state.assigned': 'Назначена',
  'state.executing': 'Выполняется',
  'state.awaiting-review': 'Ждёт проверки',
  'state.reviewing': 'На проверке',
  'state.approved': 'Одобрена',
  'state.integrating': 'Вливается',
  'state.done': 'Готово',
  'state.blocked': 'Заблокирована',
  'state.changes-requested': 'Нужны правки',
  'state.failed': 'Упала',
  'state.cancelled': 'Отменена',
  'state.superseded': 'Заменена',
  'state.needs-attention': 'Нужно внимание',
  'attention.reconciliation-divergence': 'MyWork и граф задач по-разному видят эту задачу',
  'attention.adapter-unavailable-with-live-attempt': 'Граф задач пропал во время попытки',
  'attention.budget-exhausted': 'Бюджет исчерпан',
  'attention.human-gate-deadline-exceeded': 'Решение человека просрочено',
  'attention.retry-budget-exhausted': 'Все повторы израсходованы',
  'attention.dependency-unresolvable-after-void': 'Зависимость аннулирована и не может быть выполнена',
  'attention.lease-lost-without-successor': 'Контроллер потерял аренду, и никто её не принял',
  'attention.attempt-stalled': 'Попытка перестала продвигаться',
  'attention.claim-recovery-refused': 'Прерванный захват задачи не удалось восстановить',
  'attention.attempt-recovery-refused': 'Просроченную попытку не удалось закрыть',
}

/** Dictionaries by language id, as the locale service registers them. */
export const DICTIONARIES: Readonly<Record<'en' | 'ru' | 'zh', Words>> = Object.freeze({ en, ru, zh: en })

/** A translate function: key plus named parameters. */
export type Translate = (key: WordKey, params?: Readonly<Record<string, string | number>>) => string

/**
 * Fill `{name}` placeholders.
 * @param template - the dictionary entry.
 * @param params - named values.
 */
export function format(template: string, params?: Readonly<Record<string, string | number>>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = params[name]
    return value === undefined ? whole : String(value)
  })
}

/**
 * A translate function over one fixed dictionary; the fallback when the page
 * has no locale service, and the one tests use.
 * @param language - `ru` or anything else for English.
 */
export function staticTranslate(language: string): Translate {
  const words = language.toLowerCase().startsWith('ru') ? ru : en
  return (key, params) => format(words[key] ?? key, params)
}
