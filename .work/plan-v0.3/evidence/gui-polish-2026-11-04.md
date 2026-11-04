# GUI polish и устойчивые проверки — 2026-11-04

Рабочая копия: `H:/Repo/DSH-MyWork`, ветка `stage5/board-surface`. Продолжение принятого GUI (`1b7f63c`, `64a672e`); backend-изменения Claude не входят в этот GUI-срез.

## Реализовано

- Корневые build/typecheck/test/check/pack:local/verify:profile используют существующую named-lock инфраструктуру с общим `workspace` lock; build и typecheck пакетов явно последовательные. Порядок check сохранён: runtime → types → build → smoke → tests → plan → repository-only ledgers. Ошибка останавливает цепочку. Журналы файловые: `.tmp/checks/<pid>/`.
- Существующие CLI-аргументы build/typecheck/test/pack/profile сохраняются; флаги check достигают последнего ledger step, не превращаясь в фильтр тестов. Регрессия потери `--keep`/`--dsh-bin` воспроизведена RED на fixture и исправлена. Профиль для этого теста не запускается.
- Живой владелец не теряет lock из-за возраста. Восстановление мёртвого владельца сериализовано отдельным `.reap`, чтобы конкурирующие восстановители не удалили новый live lock. Ошибки доступа не превращаются в бесконечный цикл.
- FLIP на native Web Animations API: transform, 190 ms, только собственная подтверждённая pointer-операция после server response и refresh. Фоновое обновление и клавиатура не получают пространственной анимации; reduced-motion отключает её. Прерывание отменяет собственные анимации, scroll/resize сбрасывают измерения. Измеряется только видимый срез, максимум 96 карточек; поиск места вставки использует двоичный поиск вместо измерения всех карточек.
- Native drag edge autoscroll: горизонтально по доске и вертикально по текущей колонке, скорость зависит от близости к краю, максимум 600 px/s с ограничением шага кадра. Drop/dragend/blur/unmount прекращают прокрутку. Refused lanes не становятся допустимыми; меню и клавиатура сохранены. Индикатор вставки получил постоянный action color и маркер начала линии.
- Шесть цветных колонок, полные подписи и полосы active/review 2.2 s сохранены. На низком viewport можно прокрутить шапку, не потеряв доску. Coarse-pointer controls имеют минимум 44 px, поле причины — 16 px; hover применяется к точному указателю. Учтены safe-area верх/низ полноэкранного инспектора.

Серверные API/статусы/правила перемещения не менялись; новых зависимостей нет.

## Браузерная проверка

Встроенный браузер, production React 18.3.1, отдельный localhost preview и SQLite в `.tmp/gui-preview/state/`; рабочий профиль не используется. [Измерения и матрица](gui-polish-validation-2026-11-04.json).

- 32 сочетания ru/en × light/dark × 320×180, 360×720, 640×360, 820×720, 1102×720, 1280×720, 1462×900, 1920×1080. Нет page overflow, обрезанных названий колонок/статусов; desktop показывает все шесть колонок. 320×180 и 640×360 проверяют reflow, эквивалентный 400%/200% для исходного 1280×720; native browser zoom отдельно не измерялся.
- Coarse-pointer после исправления CSS cascade: move/segment 44 px, textarea 16 px (до исправления: segment40, textarea13).
- Native pointer reorder с задержкой сервера 4 s: pending сохраняет старый порядок; две WAAPI transform-анимации по 190 ms появились через 4093 ms. Автоматический DOM click даёт активацию без pointer detail и корректно не включает FLIP.
- Настоящее drag: доска прокрутилась на 874 px до конца; после отпускания drag/pending сняты. Нельзя drop в запрещённую колонку.
- Нативный modal, Tab внутри панели, Escape и возврат фокуса к исходной карточке; forced colors дают системную границу; reduced-motion даёт transition0.
- Поздний TASK_CONFLICT по GUI-03 не заменил текст, карточку или фокус черновика GUI-04.
- Скриншоты: `gui-polish-light-1280.png`, `gui-polish-dark-1280.png`, `gui-polish-mobile-360.png` в каталоге артефактов этого чата. Предпросмотр: `http://127.0.0.1:4179/#ru`.

## Производительность и решения

Однократные CDP Performance deltas, без CPU throttling, при параллельной общей проверке: 500 видимых карточек — TaskDuration154 ms, JS heap10 MiB; 2000 — TaskDuration663 ms, heap17 MiB. Открытие инспектора на 2000 — TaskDuration724 ms, включая style recalculation252 ms. Это CPU-дельты тестового сценария с автоматизацией, не INP и не статистический performance budget.

**Ruling:** карточки остаются в DOM для сохранения текущих focus/drag/AT semantics; виртуализация не добавлена без отдельной проверки этих сценариев. Цена решения — заметная задержка на 2000 карточках; большой board performance gate остаётся открытым. Ограничение геометрических измерений уже проверено на 2000 карточках (<80 чтений rect для motion, <20 для drag insertion). Нативный content-visibility рассмотрен по [Chrome guidance](https://developer.chrome.com/docs/modern-web-guidance/guides/performance/performance), но не внедрён без проверки scroll anchoring, разной высоты карточек и AT.

**Ruling:** GUI polish не закрывает T10 session/evidence production wiring. T05-D1 (`a749391`) запустил независимого ревьюера, но T05-D2 composed reject→retry→approve→integrate и human recovery T07/T08 ещё не приняты; см. [T05-D1](stage5-t05d-review-runner-2026-11-04.md). Цена решения — реальная session/evidence-приёмка остаётся отдельным шагом.

## Верификация

- Финальные чистые source tests motion/drag/workspace-lock: 11/11 GREEN (`.tmp/gui-preview/polish-source-final.log`).
- Конкурирующие восстановители lock: воспроизведён RED (6 из 8 критических секций потеряли эксклюзивность), затем workspace-check 5/5 GREEN.
- Первый полный check завершил runtime, workspace types, последовательный build, smoke; тесты 1993/1996. Три сбоя: два прежних структурных ожидания root runner и устаревший `slice(0,-13)` в migration journal. Проверки runner теперь исполняют семь шагов на изолированном fixture и доказывают остановку на ошибке; migration проверяет весь прежний prefix по фактической длине deployed journal. Повтор этих сьютов — 11/11 GREEN.
- Финальный общий gate: **PASS, 2013/2013**, exitCode0, 974.38 s, tests706.40 s; runtime/types/serial build/smoke/plan/repository-only ledgers прошли. Журнал `.tmp/gui-preview/polish-detached-check.log`, статус `.tmp/gui-preview/polish-detached-status.json`. Прерванный промежуточный запуск на build не считается проверкой.
- После этого gate уточнена подпись отмены: «Убирает с доски» / «Leaves the board», без обещания отсутствующей колонки Closed. Регрессионный тест сначала RED (`CancelledClosedneeds a reason`); после правки web types/client build — PASS, весь затронутый GUI/runner/migration набор — 127/127 GREEN. Подпись также проверена во встроенном браузере; screenshot `gui-polish-cancel-menu.png`.

Независимый reviewer подтвердил CSS cascade defects; они воспроизведены браузером и исправлены. Его полный проход прерван лимитом сервиса. Авторская допроверка нашла и исправила dead-owner recovery race; она не объявляется завершённым независимым ревью.

## Ограничения

- NVDA и физический телефон не проверены; использованы браузерные keyboard/AX/coarse-pointer проверки. Полная независимая ревью-приёмка не завершена.
- После crash непосредственно внутри короткого recovery может остаться `.reap`; это fail-closed, а не разрешение второй сборки. Удалять такой marker можно после проверки отсутствия процесса recovery. Обычный abandoned workspace lock восстанавливается автоматически. Ожидание занятого lock ограничено 180 s.
- Прямые package build/test команды обходят общий root lock; их нельзя запускать параллельно с gate. Общий lock не замораживает редактирование исходников другими агентами.
- Архивирование старого managed preview по-прежнему недоступно, пока он primary checkout этого чата; принудительное удаление не выполнялось. Профиль и ОС из этого GUI-среза не менялись.
