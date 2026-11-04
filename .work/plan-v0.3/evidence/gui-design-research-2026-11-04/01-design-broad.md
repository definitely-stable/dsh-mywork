## 1. Что нашёл нового

Главный сдвиг: спор не «цвет против монохрома», а **где именно живёт цвет**. Planka и Plane держат колонки и карточки нейтральными, а статус показывает точкой, иконкой или акцентной рамкой. Notion в 2021 залил и колонки, и карточки: в dark mode текст стал нечитаемым, пользователи с дальтонизмом перестали различать статусы; компания откатила изменение и вернула его с опцией. Это два полюса; текущий 4% lane tint — между ними.

Второе: **7 равных hue не обязательны**. NN/g ещё в 2021 советовал 2–3 цвета и 60-30-10; SaaSUI в 2026 прямо предупреждает: если красным/флажком помечено слишком много карточек, «ничего не выделяется». 7 подписей можно сохранить, но цветовых семейств сделать меньше.

Третье: **review — не второстепенный статус**. В агентной доске человек нужен и на review, и на error; error может быть автоматически перезапущен, а review — узкое место. Иерархию стоит строить по «кто должен действовать сейчас», а не по «плохости» статуса.

Четвёртое: SaaSUI рекомендует optimistic update, но нам это не подходит: статус меняется только после ответа сервера. Это полезный контрпример: не все «лучшие практики» переносимы.

## 2. Источники

| URL, дата, тип | Приём и работающий пример | Польза у нас | Риск / контраргумент |
|---|---|---|---|
| [r/Asana](https://www.reddit.com/r/Asana/comments/1dnfbkk/are_there_any_plug_ins_or_widgets_that_will_add/) · 2024-06-24 · **C** | «Monocolor of the board really doesn’t work for me»; в комментариях советуют tags/custom fields вместо заливки. | Подтверждает спрос на цвет; цвет можно давать в метаданных, не заливая всё. | Один пользователь; это не исследование. |
| [r/Notion](https://www.reddit.com/r/Notion/comments/q6b0bu/official_petition_to_revert_the_kanban_board/) · 2021-10-12 · **C, исторический** | Полная заливка колонок; в dark mode цвет наложился и на карточки. Часть пользователей хвалит, часть называет «rainbow vomit»; жалуются на контраст и дальтонизм. Notion отключил и вернул с опцией. | Главный аргумент: **не тонировать карточки**, dark mode делать непрозрачным. | Старое; но детали и последствия подтверждены комментариями. |
| [UX Patterns](https://uxpatterns.dev/patterns/data-display/kanban-board) · 2026-03-14 · **C** | «Do not hide essential data behind horizontal scrolling without a fallback»; «do not bury key actions where they only appear on hover»; «do not make all cards equally important». | Текущие edge fade + `‹ ›` — уже fallback; move-кнопка имеет постоянную область; нужна иерархия карточек. | Общие рекомендации, без эмпирики. |
| [SaaSUI](https://www.saasui.design/blog/saas-kanban-board-ux-patterns) · 2026-07-12 · **C** | Колонки с count/limit; карточка — «scanning object»; «restraint with color»; keyboard move. | Поддерживает счётчики, скан-иерархию и клавиатуру; помогает с review/error. | Советует optimistic update — **отвергаю** из-за server-confirmed статуса. |
| [NN/g](https://www.nngroup.com/articles/color-enhance-design/) · 2021-06-06 · **C, исторический** | «Limit your palette to three colors»; 60-30-10; проверять color blindness. | Аргумент сократить 7 hue до 5 семейств. | Не про доски; 2021 год. |
| [Planka repo](https://github.com/plankanban/planka/blob/master/client/src/components/lists/List/List.module.scss) · обновлён 2026-11-02 · **B** | Колонка `#dfe3e6`, карточка `#fff`; цвет — только точка `headerNameColor` рядом с названием. | Нейтральные карточки + цветной маркер; меньше «заливки». | Точка слишком слаба для 7 статусов; пользователь хочет пастель. |
| [Plane repo](https://github.com/makeplane/plane/blob/preview/apps/space/components/issues/issue-layouts/kanban/headers/group-by-card.tsx) · обновлён 2026-11-03 · **B** | Header: icon + title + count; карточка `bg-layer-2`, hover border/shadow, peek — `border-accent-strong`. | Акцентная рамка выбранного/peek; нейтральная карточка. | Слишком монохромно; пользователь такой вариант отверг. |
| [Phabricator live board](https://secure.phabricator.com/project/board/1/) · live 2026-11-04 · **B, legacy** | 12 узких колонок с названиями и счётчиками; доска живая, но пустая/архивная. | Показывает предел плотности: 12 колонок уже тяжело. | Легаси-визуал; не современный эталон. |
| [Planka live demo](https://pro.demo.planka.cloud/login) · live 2026-11-04 · **B, ограниченно** | Демо-инстанс доступен, но доска за логином; визуально проверен только вход, CSS — из repo. | Живой продукт, не только код. | Доску целиком не открывал; не выдаю за проверенную. |

## 3. Что пересмотрел

- **7 равных hue → 5 цветовых семейств.** Было: «7 статусов = 7 hue». Теперь: neutral (queue/closed), cool (ready/active), amber (review), red (error), green (done). 7 подписей остаются, но цвет не обязан быть уникальным у каждой; различают иконка, позиция и текст.
- **Error — не всегда первый акцент.** Было: error громче всех. Теперь: review и error оба высокие, потому что оба требуют человека; error может быть временным, review — бутылочным горлом. Error остаётся красным и чуть сильнее, но review не «второй сорт».
- **2px ring + wash + border → один rail + один outline.** Было: selected = 2px ring + 4% wash. Теперь: selected = 3px левый rail + 4% wash; focus = 2px outline offset 2; hover = border + shadow. Меньше кольцевого шума, как в Planka/Plane.
- **Progress line → не добавлять без теста.** Было: 2px scroll progress. Теперь: текущие edge fade + `‹ ›` + клавиатура уже fallback; progress line — лишний chrome. Мини-карта с прямоугольником вьюпорта (идея из сниппета Built for Mars) — только кандидат после проверки, я её не открыл.
- **Цвет на карточках → запретить.** Было: «lane tint 4–7%». Теперь: тонировать только колонку, rail, count, icon; карточка всегда нейтральная. В dark mode — непрозрачные поверхности, не alpha-наложение, иначе повтор Notion.
- **Optimistic update → отклонить.** SaaSUI советует, но продукт требует server confirmation; показывать успех до ответа нельзя.

## 4. Лучшие предложения

**1. Пять семейств + attention ladder.** `queue` — neutral, `closed` — neutral/muted; `ready` — teal, `active` — blue; `review` — amber; `error` — red; `done` — green. Review 6% lane, error 7%, error rail 4px; review rail 3px; остальные 4%/3px. Active сохраняет полосу 2.2s, review/error статичны. **Приёмка:** grayscale + deuteranopia/protanopia на 1280/360 — все 7 различаются по label+icon+position; review и error — первые периферийные акценты; текст ≥4.5:1, иконки/фокус ≥3:1; карточки без тона.

**2. Тонировать только колонку.** Lane tint 4/6/7%, card surface всегда нейтральная; dark mode — opaque surface, без alpha на карточках. **Приёмка:** light/dark скриншоты; текст карточек ≥4.5:1; граница карточка/колонка читается; нет цветного фона карточки; ошибка колонки видна без тонирования карточек.

**3. Selected/focus без двойного кольца.** Selected: 3px левый tone rail + 4% wash. Focus-visible: 2px outline offset 2. Hover: border `line-2` + shadow. **Приёмка:** selected+focused видны одновременно; focus ring 3:1 к колонке и карточке; нет layout shift; Tab/Escape/return и M/Alt не сломаны.

**4. Оставить текущий scroll fallback.** Edge fade + `‹ ›` + клавиатура; не добавлять progress line. **Приёмка:** на 1280 видно, что есть ещё колонки; keyboard arrows scroll; нет горизонтального выхода страницы; 264px не уменьшать. Если тест покажет, что cue не замечают — 7-точечная мини-карта с прямоугольником вьюпорта, но только после проверки.

## 5. Что отбросил

- Полная заливка колонок **и карточек** — Notion dark mode, контраст и дальтонизм.
- 7 равноценных hue — NN/g 2–3 цвета, SaaSUI color restraint, Planka/Plane минимальный цвет.
- Монохромный клон — Asana-тред прямо говорит, что monocolor не работает; пользователь тоже отверг.
- Optimistic update — противоречит server-confirmed статусу.
- Сворачивание пустых колонок — экономит место, но скрывает статусы; пользователь просил полные названия.
- 12 колонок Phabricator — слишком плотно; 7 уже верхняя граница, Carbon говорит про 5–6 индикаторов.
- Progress line и двойное кольцо selected — лишний chrome/шум без доказанной пользы.
- Цвет как единственный признак — Notion-тред и WCAG 1.4.1.

## 6. Что не удалось открыть

Reddit HTML/JSON отдаёт 403; два треда прочитаны через `.rss`, но без голосов и полной страницы. Built for Mars открылся только шапкой; идея мини-карты — из поискового сниппета, не проверена. Planka live demo — только login, доска за учётными данными. Taiga public board отдаёт SPA-оболочку, визуально не проверен. Trello templates, OpenProject demo, Kanboard demo, Wekan demo — 404/transport. GitHub public projects — 404; живую GitHub-доску не открыл. Phabricator-доски живые, но пустые/архивные — только структура колонок.