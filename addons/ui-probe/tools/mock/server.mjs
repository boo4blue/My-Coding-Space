// A fake "@minecraft/server" for the probe test. It records messages and keeps
// the event handlers, so a test can fire an item use or a script event.
export const state = {
  players: [],
  messages: [],
  queue: [],
  handlers: { itemUse: [], playerSpawn: [], scriptEvent: [] },
};

export const system = {
  currentTick: 0,
  run(callback) {
    state.queue.push(callback);
  },
  runInterval() {
    return 1;
  },
  clearRun() {},
  afterEvents: {
    scriptEventReceive: {
      subscribe(handler) {
        state.handlers.scriptEvent.push(handler);
      },
    },
  },
};

export const world = {
  afterEvents: {
    itemUse: {
      subscribe(handler) {
        state.handlers.itemUse.push(handler);
      },
    },
    playerSpawn: {
      subscribe(handler) {
        state.handlers.playerSpawn.push(handler);
      },
    },
  },
  getAllPlayers() {
    return state.players;
  },
  sendMessage(text) {
    state.messages.push(String(text));
  },
};

export class ItemStack {
  constructor(typeId, amount = 1) {
    this.typeId = typeId;
    this.amount = amount;
  }
}

export function makePlayer(name = "Tester") {
  const player = {
    id: "p1",
    name,
    typeId: "minecraft:player",
    messages: [],
    sendMessage(text) {
      player.messages.push(String(text));
      state.messages.push(String(text));
    },
  };
  state.players.push(player);
  return player;
}
