/** A replay on the page, as the clock sees it. */
export type Player = {
  /** How much of its picture is in the window, from 0 to 1. */
  seen: number;
  /** Whether it plays when it has its turn. A visitor's pause turns this off. */
  wants: boolean;
  advance(seconds: number): void;
  onTurn(playing: boolean): void;
};

const players = new Set<Player>();
let current: Player | undefined;
/** The one the visitor started. It goes first for as long as it is in view. */
let asked: Player | undefined;
let frame = 0;
let last = 0;

const ready = (player?: Player) =>
  player && player.wants && player.seen >= 0.5 ? player : undefined;

/** Gives the turn to one player at most: the one in clearest view. */
export function takeTurns() {
  let next = ready(asked) ?? ready(current);
  if (!ready(asked))
    for (const player of players)
      if (ready(player) && (!next || player.seen > next.seen)) next = player;
  if (next !== current) {
    current?.onTurn(false);
    current = next;
    next?.onTurn(true);
  }
  if (current && !frame) {
    last = 0;
    frame = requestAnimationFrame(tick);
  }
}

function tick(now: number) {
  frame = 0;
  if (!current) return;
  // After a hidden tab or a busy moment it goes on from where it was.
  if (last) current.advance(Math.min(0.1, (now - last) / 1000));
  last = now;
  frame = requestAnimationFrame(tick);
}

export function join(player: Player) {
  players.add(player);
  return () => {
    players.delete(player);
    if (asked === player) asked = undefined;
    if (current === player) current = undefined;
    takeTurns();
  };
}

export function play(player: Player) {
  player.wants = true;
  asked = player;
  takeTurns();
}

export function pause(player: Player) {
  player.wants = false;
  if (asked === player) asked = undefined;
  takeTurns();
}
