# Дополнение: широкий поиск по kanban-интеракциям — 2026-11-04

**1. Что нашёл нового**

Главный сдвиг: в production-разборах kanban обсуждают не easing, а **Pointer Events + drag layer**: HTML5 DnD считают ограниченным для кастомного preview, touch и управления drop-анимацией. Но Reddit показывает обратное: DnD реально нужен — один разработчик поддерживает планирование для 150+ подрядчиков, и «отнять DnD» означало бы бунт. Проблемы не в самом жесте, а в mobile, accidental drag, accessibility и синхронизации.

Второй новый вывод: **auto-scroll — самый хрупкий участок**. Даже dnd-kit имеет issues с runaway-скроллом, jitter и прыжком после drop. Третий: **optimistic UI — отраслевой стандарт** для устранения flicker, но у MyWork он запрещён для статуса; значит, нужно сильнее инвестировать в честное pending-состояние. Четвёртый: бесконечные auto-triggered анимации критикуют UX-исследователи; полосы «В работе» и «Проверка» сохраняем по требованию, но сдерживаем, а не тиражируем.

**2. Источники**

Все страницы открыты 2026-11-04. Тип: **А** — нормативное/официальное, **Б** — проверяемая реализация/код, **В** — личный опыт, **Г** — эстетическая гипотеза.

| URL, дата | Тип | Конкретный приём и пример | Польза у нас | Риск/контраргумент |
|---|---|---|---|---|
| reddit.com/r/webdev/comments/1n7ilw2/…, 2025-09-03 | В | Автор: HTML5 DnD «mouse only», touch не работает; полифиллы и библиотеки лагают; Shadow DOM ломает DnD; SortableJS советуют, но автор говорит, что тот тоже не держит Shadow DOM | Подтверждает: текущий native DnD нельзя считать touch-путём; move sheet остаётся основным на mobile | Один автор, без кода; это не benchmark |
| reddit.com/r/webdev/comments/1djykmb/…, 2024-06-20 | В | Ветка: mobile-first убил DnD; нужны haptic/visual feedback, выход из accidental drag, accessibility fallback, sync; кто-то на mobile уходит в list view; другой поддерживает 150+ подрядчиков и не отдаст DnD | Не удалять DnD; сохранять menu/клавиатуру; не обещать touch-drag | Мнения, 2024; не универсальный факт |
| javascriptbit.com/frontend-system-design-kanban-board, 2026-09-07 | Б/В | Pointer Events + `setPointerCapture`; отдельный drag layer на `translate3d`; auto-scroll 40 px; rAF-batched placeholder; FLIP 150 ms; optimistic move с debounce 300 ms | Архитектура для 60 fps; FLIP 150 ms; auto-scroll как state machine | Код в статье не запускал; optimistic противоречит нашему серверу |
| marmelab.com/blog/2026/01/15/building-a-kanban-board-with-shadcn.html, 2026-01-15 + repo | Б | `@hello-pangea/dnd`; optimistic local state убирает flicker; затем sync с backend; edit — `pessimistic`; drag-стиль `rotate-2` | Показывает цену ожидания сервера и почему pending должен быть явным | 3 колонки, без 2000 карточек; `rotate-2` — вкусовщина |
| trevorcalabro.substack.com/p/most-ui-animations-shouldnt-exist, 2025-04-11 | В/Г | Auto-triggered/looping motion критикуется; пользовательские feedback-анимации — другое; ссылается на NN/g и WCAG 2.2.2 | Аргумент сдерживать 2.2 s loops и не добавлять новые | Авторская аргументация, не kanban-исследование |
| github.com/clauderic/dnd-kit/issues/1108, 2023-04-20 — 2026-04-10 | Б | Горизонтальные колонки + вертикальный scroll: auto-scroll уезжает до конца; React 18; 6.3.1 чинит частично; в 2026 найден root cause — нет cleanup интервала и агрессивный сбор scroll-ancestors; workaround `canScroll` только window | Прямой список того, что сломать в нашем nested layout | Библиотечная специфика; но паттерн тот же |
| github.com/clauderic/dnd-kit/issues/1379, 2024-04-01 — 2026-02-16 | Б | 50 items на mobile лагают; `useSortable` ре-рендерит всё; memo + debounce 75 ms помогает, но прыгают контейнеры; owner говорит о полном rewrite в 2026 | Не добавлять библиотеку «ради DnD»; измерять re-render | Старая версия; rewrite может изменить вывод |
| github.com/atlassian/pragmatic-drag-and-drop/issues/15, 2024-04-02 — 2025-06-18 | Б | Shadow DOM retargeting ломает native DnD; пользователи патчат `composedPath`; issue всё ещё open | Проверить Shadow DOM/plugin-host до drag-работ | Частный случай web components |
| github.com/SortableJS/Sortable + sortablejs.github.io/Sortable/, дата не указана | Б | Native HTML5 DnD + fallback clone; `animation:150`, `ghostClass`, `forceFallback`, AutoScroll plugin; touch через fallback | 150 ms — отраслевая норма; fallback-клон как альтернатива native preview | Библиотека; не React-2000 |
| base-ui.com/react/components/drawer, v1.9.0, дата не указана | А/Б | CSS transitions через `data-starting-style`/`data-ending-style`; swipe progress; duration на отпускании масштабируется velocity; прерываемое закрытие | Замена `setTimeout` в инспекторе на state-driven transition | Не kanban; демо не кликал |
| w3.org/WAI/WCAG22/Understanding/pause-stop-hide.html, обновлено 2026-08-10 | А | Движущееся/мигающее >5 s в параллель с контентом требует pause/stop/hide, если не essential | Оценить 2.2 s полосы; не заявлять соответствие без механизма | Level A; loader может быть essential |

**3. Что пересмотрел**

- **«Native DnD + WAAPI достаточно» — нет.** Для desktop native ещё работает, но для touch, кастомного preview и управления drop-анимацией он ограничен. Reddit 2025, JavaScriptBit и Pragmatic issue #15 сходятся. Но SortableJS показывает, что native можно спасти fallback-клоном; поэтому не «всё пропало», а «не инвестировать в native preview как в решение».
- **Перелёт между колонками 200 ms — лишний.** JavaScriptBit и Marmelab используют placeholder + FLIP 150 ms, без полёта через всю доску. Мой прошлый «ограниченный перелёт» был переусложнением. Лучше: 150 ms посадка на месте + лёгкий scale 1.02→1.
- **Auto-scroll 48 px / 6→24 px/кадр — слишком наивно.** dnd-kit #1108 показывает runaway и jump после drop; проблема в nested scroll containers и cleanup. Нужен state machine, а не interval.
- **«2.2 s — просто ambient, всё нормально» — слишком мягко.** Auto-triggered loops критикуют; полосы сохраняем по требованию, но только для видимых live-карточек, с паузой вне экрана/вкладки и без новых циклов. Полосу «Проверка» не трогаем.
- **Optimistic UI — стандарт, но не для статуса.** JavaScriptBit и Marmelab оптимистично двигают карточку и откатываются; у нас это запрещено. Компенсация — явное «отправляется», а не пустое ожидание.
- **«Библиотека не нужна» — остаётся, но причина другая.** dnd-kit #1108/#1379 и hello-pangea React 19 issues показывают: библиотеки приносят свои bugs и churn. Они не решают серверную истину и 2000 карточек.

**4. Лучшие предложения**

**1. Auto-scroll как scoped state machine.** Скроллить только внутренний scroller колонки под указателем; горизонтально — только у края доски. Одна ось за кадр, rAF, задержка 150–250 ms, ramp 6→24 px/кадр; `scroll-behavior:auto` на время drag. Обязательные stop: уход указателя, drop, dragend, unmount, `document.hidden`. Не обходить всех scroll-ancestors, как dnd-kit; хранить один контейнер. Приёмка: колонка на 50 карточек сверху донизу ≤4 s; после drop `scrollTop` не меняется 1 s; остановка ≤1 кадра; нет page-scroll; 2000 карточек — без long task >50 ms; тест nested board+lane.

**2. Подтверждённая посадка 150 ms, без перелёта.** Только после snapshot. В одной колонке — FLIP перемещаемой и максимум 8 соседей, 150 ms, `cubic-bezier(.2,.8,.2,1)`; на 2000 — только перемещаемая. Между колонками — 120 ms fade + 8 px вертикальная посадка, без траектории через доску. Финальный scale 1.02→1. Ack 400–700 ms в тоне целевой колонки, не success-green для error. Reduced motion — статическая рамка 1 px. Приёмка: до ack карточка не двигается; CLS 0; ≤8 animated nodes; 4× CPU ≤250 ms; отмена без скачка >2 px; error не зелёный.

**3. Решение о drag-архитектуре, а не косметика native.** Для одобренной итерации: native DnD только на fine pointer, move sheet — единственный touch-путь; не обещать drag на mobile. `setDragImage` с упрощённым клоном ≤280×280 пробовать только после теста Chrome/Firefox/Safari, Windows 125/150 % и touch; если нестабильно — не тратить силы. Если drag на mobile станет обязательным — отдельный spike на Pointer Events + `setPointerCapture` + drag layer, без библиотеки. Приёмка spike: 2000 карточек, 7 колонок, 60 fps target, нет page-scroll, работает nested lane scroll, клавиатура/меню сохранены.

**4. Сдерживание ambient-движения.** Полосы «В работе»/«Проверка» оставить, но анимировать только видимые live-карточки; offscreen и hidden tab — пауза; не добавлять новые бесконечные циклы; не масштабировать 2.2 s на все карточки. Pending: если ack >800 ms, показать «сохраняется» текстом на карточке/в инспекторе; при отказе — оставить карточку и причину, без shake. Приёмка: `document.getAnimations()` считает только видимые live-полосы; hidden tab — 0; 10 moves/10 s без очереди; статус до ack не меняется; live region — одно объявление.

**5. Отбросил**

- Optimistic status (JavaScriptBit, Marmelab) — нарушает серверную истину; оптимистичны только preview и линия сброса.
- Полный cross-column flight и View Transitions — JSBit использует FLIP, VT не прерывается и блокирует pointer events.
- dnd-kit/SortableJS/Motion как библиотеку — свои bugs (#1108, #1379), churn и React-версии; не решает наши ограничения.
- Native preview как приоритет — нативный ghost ограничен; сначала тест, потом investment.
- Global `setInterval`/mouse listener для auto-scroll — прямой путь к runaway из #1108.
- Placeholder-gap на 2000 карточках — line-only дешевле; gap допустим на 100/500.
- Удаление 2.2 s полос — запрещено требованием; сдерживаем, а не убираем.
- Зелёный ack для любого перехода и error shake — семантически неверно.

**6. Что не удалось открыть**

Прямые страницы Reddit отдают 403/429; два треда прочитаны через RSS целиком, r/reactjs «Kanban board performance» (2021) не открылся — не цитирую. dnd-kit Storybook/Chromatic и examples.dndkit.com вернули только badge Chromatic; как live demo не использую. SVAR live demo не отдал тело. Base UI Drawer открыт как docs-демо, но интерактивно не кликал; утверждения — по атрибутам и CSS. Код JavaScriptBit/Marmelab не запускал; это статья/репозиторий, не мой benchmark.