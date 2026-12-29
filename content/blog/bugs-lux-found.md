---
title: Six bugs Lux found in our own apps
topic: Product
description: Six real bugs Lux found in six apps, replayed step by step on the version it tested and again after the fix.
summary: A map game says St. Petersburg is 8,407 km from St. Petersburg. Watch that bug happen, and five more from real apps.
cover: /bugs/cities/cover.webp
coverAlt: A world map with a dotted line across the Atlantic, from St. Petersburg in Florida to a pin labeled "Your pin" near St. Petersburg in Russia.
share: /blog/bugs-lux-found.jpg
shareAlt: A map with a dotted line from St. Petersburg in Florida to a pin near St. Petersburg in Russia.
author: Gavin Holtzapple
authorPhoto: /blog/authors/gavin-holtzapple.webp
date: "2026-12-24"
---

We ran Lux on six of our projects to see what it would find. None of these bugs crash anything or show an error, which makes them easy to ship without noticing. Here’s one from each project, with a replay of what Lux saw and the same steps after the fix.

## Dailyo: The right city is marked wrong

Dailyo has a daily puzzle where you find cities on a map. One question asked for St. Petersburg. Lux put its pin on the one in Russia, and the game said it was 8,407 km off. It wanted the one in Florida.

### The bug

1. Reach question 3 of the daily puzzle.

   ![A map puzzle that says Find St. Petersburg.](/bugs/cities/before-1.webp "pointer 92.7 31.7; mark 1.2 18.6 24.6 5.6")

2. Enlarge the map.

   ![The enlarged world map.](/bugs/cities/before-2.webp "pointer 59 18")

3. Put the pin on St. Petersburg, Russia.

   ![A pin on St. Petersburg, Russia.](/bugs/cities/before-3.webp "pointer 50 93.7")

4. Press Check pin. The game wanted Florida.

   ![The result: St. Petersburg, United States. 8,407 km away.](/bugs/cities/before-4.webp "mark 1.8 74.1 20.1 5.5")

### After the fix

1. Reach question 3. It now names the country.

   ![A map puzzle that says Find St. Petersburg, United States.](/bugs/cities/after-1.webp "pointer 92.7 31.7; mark 1.2 18.6 41.5 5.6")

2. Enlarge the map.

   ![The enlarged world map.](/bugs/cities/after-2.webp "pointer 23.3 34.7")

3. Put the pin on St. Petersburg, Florida.

   ![A pin on St. Petersburg, Florida.](/bugs/cities/after-3.webp "pointer 50 93.7")

4. Press Check pin. 4 km away.

   ![The result: 4 km away.](/bugs/cities/after-4.webp "mark 1.8 74.1 14.4 5.5")

Nothing in the question said which country it meant, and you only found out after you answered. It wasn’t the only one, either: eight names in the game belong to two cities. When a name is shared, [the question now includes the country](https://github.com/gholtzap/Dailyo/pull/248).

## Model release dates: The DeepSeek filter finds nothing

Model release dates is a catalog of AI models that you can filter by provider. When Lux picked DeepSeek, the table came back empty, as if DeepSeek had never released a model. The catalog has seven.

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

The filter was asking for `deepseek-ai`, but the catalog lists the company as `deepseek`, so nothing could ever match. The request still came back as 200 OK, which made it look like there was simply nothing to show. [We fixed the name](https://github.com/gholtzap/model-release-dates/pull/1), and all seven models are there.

## Nutritionmaxx: Per serving changes nothing

Nutritionmaxx shows how much of your day a food covers, per 100 grams or per serving. Switching to Per serving changed the label but not the numbers. Seeds still showed 24% of your daily calories, which is the number for 100 grams. A serving is about 7%.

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

This is the kind of bug that’s easy to believe, because 24% doesn’t look wrong on its own. The averages for each category [now use each food’s serving size](https://github.com/gholtzap/nutritionmaxx/pull/12).

## Hexmix: Compare throws away your colors

Hexmix lets you try out color palettes on a sample site. Lux set ivory text on a navy background, opened a comparison with another palette and closed it again. Its colors were gone, and Undo couldn’t bring them back.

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

Opening the comparison had replaced the ivory and navy with a neutral gray and black, and closing it kept them. Comparing palettes [now leaves your own colors alone](https://github.com/gholtzap/hexmix/pull/242).

## React ASCII: Search ignores what you type

React ASCII is a component library made entirely of text characters, and its dashboard has a command palette. Lux opened it and typed “scale”. The search box stayed empty, and all eight commands stayed on the list.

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

Every key was cleared before the next one arrived, at every typing speed we tried. The box [now keeps what you type](https://github.com/gholtzap/react-ascii/pull/6) and narrows the list as you go.

## State diagram tool: The edit box opens in the wrong place

This tool lets you draw state diagrams and click a label to edit it. Lux zoomed in to 249% and clicked one. The edit box opened over empty canvas, more than 200 pixels away.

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

The box was opening where the label would have been without any zoom. Edit boxes [now follow the zoom](https://github.com/gholtzap/state-diagram-tool/pull/3).

## Try it on your own code

All six are fixed now. If you’d like to see what Lux finds in your project, [connect your repo](/sign-up) and start a run.
