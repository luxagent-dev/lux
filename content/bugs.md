---
title: Bugs Lux found
description: Six real bugs Lux found in six apps, replayed step by step on the version it tested and again after the fix.
---

Six real bugs, one from each of six apps. Watch each one happen on the version Lux tested, then after the fix. They come from [86 reports we checked](/accuracy).

## Model release dates: The DeepSeek filter finds nothing

Choose DeepSeek and the page says 0 rows, as if DeepSeek had never released a model. The catalog has seven.

### The bug

1. Open the list of models.

   ![The Model release dates page with a table of models and search filters.](/bugs/deepseek/before-1.webp "pointer 16.1 55.3")

2. Choose DeepSeek as the provider.

   ![The Provider filter set to DeepSeek.](/bugs/deepseek/before-2.webp "pointer 95.9 14.4")

3. Press Search. The table is empty.

   ![An empty table that says 200 OK, 0 rows.](/bugs/deepseek/before-3.webp "mark 86.7 19.5 11.7 2.4")

### After the fix

1. Open the list of models.

   ![The Model release dates page with a table of models and search filters.](/bugs/deepseek/after-1.webp "pointer 16.1 55.3")

2. Choose DeepSeek as the provider.

   ![The Provider filter set to DeepSeek.](/bugs/deepseek/after-2.webp "pointer 95.9 14.4")

3. Press Search. All seven models are there.

   ![A table of DeepSeek models that says 200 OK, 7 rows.](/bugs/deepseek/after-3.webp "mark 86.7 19.5 11.7 2.4")

### Expected

The filter shows the seven DeepSeek models.

### What Lux saw

The page asked for `deepseek-ai`. The catalog calls the company `deepseek`, so nothing could match.

### The fix

The filter now sends the name the catalog uses. [Pull request 1](https://github.com/gholtzap/model-release-dates/pull/1)

## Dailyo: The right city is marked wrong

The daily puzzle asks for St. Petersburg. Put your pin on the one in Russia and you are told you missed by 8,407 km.

### The bug

1. Reach question 3 of the daily puzzle.

   ![A map puzzle that says Find St. Petersburg.](/bugs/cities/before-1.webp "pointer 92.7 31.7; mark 1.2 18.6 24.6 5.6")

2. Enlarge the map.

   ![The enlarged world map.](/bugs/cities/before-2.webp "pointer 59 18")

3. Put the pin on St. Petersburg, Russia.

   ![A pin on St. Petersburg, Russia.](/bugs/cities/before-3.webp "pointer 50 93.7")

4. Press Check pin. The game wanted Florida.

   ![The result: St. Petersburg, United States. 8,407 km away.](/bugs/cities/before-4.webp "mark 1.8 74.1 20.1 5.5")

### After the fix

1. Reach question 3. It now names the country.

   ![A map puzzle that says Find St. Petersburg, United States.](/bugs/cities/after-1.webp "pointer 92.7 31.7; mark 1.2 18.6 41.5 5.6")

2. Enlarge the map.

   ![The enlarged world map.](/bugs/cities/after-2.webp "pointer 23.3 34.7")

3. Put the pin on St. Petersburg, Florida.

   ![A pin on St. Petersburg, Florida.](/bugs/cities/after-3.webp "pointer 50 93.7")

4. Press Check pin. 4 km away.

   ![The result: 4 km away.](/bugs/cities/after-4.webp "mark 1.8 74.1 14.4 5.5")

### Expected

The question names one city, or accepts both.

### What Lux saw

The country appeared only after you answered. Eight names in the game belong to two cities.

### The fix

When two cities share a name, the question says which country. [Pull request 248](https://github.com/gholtzap/Dailyo/pull/248)

## Nutritionmaxx: Per serving changes nothing

Turn on Per serving and seeds still show 24% of your daily calories. That is the number for 100 grams. A serving is about 7%.

### The bug

1. Open Food categories and find Seed. 100 g is 24% of your daily calories.

   ![Food categories, with the Seed card showing 24% calories.](/bugs/serving/before-1.webp "pointer 2.1 90.7; mark 59.9 35.6 37.9 28.8")

2. Turn on Per serving. It still says 24%.

   ![Per serving is on and the Seed card still shows 24% calories.](/bugs/serving/before-2.webp "mark 59.9 35.6 37.9 28.8")

### After the fix

1. Open Food categories and find Seed. 100 g is 24% of your daily calories.

   ![Food categories, with the Seed card showing 24% calories.](/bugs/serving/after-1.webp "pointer 2.1 90.7; mark 59.9 35.6 37.9 28.8")

2. Turn on Per serving. It says 7%.

   ![Per serving is on and the Seed card shows 7% calories.](/bugs/serving/after-2.webp "mark 59.9 35.6 37.9 28.8")

### Expected

The numbers change to one serving of each food.

### What Lux saw

The label changed from “per 100g” to “per serving”. The numbers did not.

### The fix

Category averages now use each food’s serving size. [Pull request 12](https://github.com/gholtzap/nutritionmaxx/pull/12)

## Hexmix: Compare throws away your colors

Set ivory text on navy, look at a comparison, and close it. Your colors are gone, and Undo can’t bring them back.

### The bug

1. Set ivory text on a navy background.

   ![A sample site with ivory text on navy.](/bugs/compare/before-1.webp "pointer 69.3 94.7")

2. Open More tools.

   ![The More tools menu, open.](/bugs/compare/before-2.webp "pointer 60.6 52.3")

3. Choose Compare palettes.

   ![Two palettes side by side, with neutral text and background.](/bugs/compare/before-3.webp "pointer 2.7 4.3")

4. Close the comparison. The navy is now black.

   ![The sample site, now light gray on near-black.](/bugs/compare/before-4.webp "mark 28.6 89.6 13.6 8.4")

### After the fix

1. Set ivory text on a navy background.

   ![A sample site with ivory text on navy.](/bugs/compare/after-1.webp "pointer 69.3 94.7")

2. Open More tools.

   ![The More tools menu, open.](/bugs/compare/after-2.webp "pointer 60.6 52.3")

3. Choose Compare palettes.

   ![Two palettes side by side, both on navy.](/bugs/compare/after-3.webp "pointer 2.7 4.3")

4. Close the comparison. The colors are still yours.

   ![The sample site, still ivory on navy.](/bugs/compare/after-4.webp "mark 28.6 89.6 13.6 8.4")

### Expected

Looking at a comparison leaves your palette alone.

### What Lux saw

Compare replaced ivory `#f2f2e9` and navy `#101820` with a neutral gray and black, and closing it kept them.

### The fix

Compare keeps the text and background you chose. [Pull request 242](https://github.com/gholtzap/hexmix/pull/242)

## React ASCII: Search ignores what you type

Open the command palette and type. The box stays empty and the list never gets shorter.

### The bug

1. Press Control and K on the dashboard.

   ![The React ASCII dashboard.](/bugs/palette/before-1.webp)

2. The command palette opens.

   ![The command palette, listing eight commands.](/bugs/palette/before-2.webp "pointer 50 24.2")

3. Type “scale”. The box is still empty.

   ![The search box is empty and all eight commands are still listed.](/bugs/palette/before-3.webp "mark 32.7 22.8 34.6 2.8")

### After the fix

1. Press Control and K on the dashboard.

   ![The React ASCII dashboard.](/bugs/palette/after-1.webp)

2. The command palette opens.

   ![The command palette, listing eight commands.](/bugs/palette/after-2.webp "pointer 50 24.2")

3. Type “scale”. One command is left.

   ![The search box says scale and one command is listed.](/bugs/palette/after-3.webp "mark 32.7 22.8 34.6 2.8")

### Expected

The list shows only commands that match.

### What Lux saw

Every key you pressed was cleared before the next one, at every typing speed we tried.

### The fix

The box keeps your text and filters the list. [Pull request 6](https://github.com/gholtzap/react-ascii/pull/6)

## State diagram tool: The edit box opens in the wrong place

Zoom in and click a label to edit it. The box opens over empty canvas, more than 200 pixels away.

### The bug

1. Open the editor with its first diagram.

   ![A diagram with three states.](/bugs/editbox/before-1.webp)

2. Press = five times to zoom in.

   ![The diagram zoomed in to 249%.](/bugs/editbox/before-2.webp "pointer 36.7 34.8")

3. Click the label “a”. Its edit box opens far below.

   ![A small edit box over empty canvas, far from the label.](/bugs/editbox/before-3.webp "mark 42.9 46.4 3.6 4.3")

### After the fix

1. Open the editor with its first diagram.

   ![A diagram with three states.](/bugs/editbox/after-1.webp)

2. Press = five times to zoom in.

   ![The diagram zoomed in to 249%.](/bugs/editbox/after-2.webp "pointer 36.7 34.8")

3. Click the label “a”. The edit box opens on it.

   ![A small edit box over the label.](/bugs/editbox/after-3.webp "mark 34.9 33 3.6 4.3")

### Expected

The box opens on the label you clicked.

### What Lux saw

The box opened where the label would be with no zoom.

### The fix

Edit boxes now follow the zoom. [Pull request 3](https://github.com/gholtzap/state-diagram-tool/pull/3)
