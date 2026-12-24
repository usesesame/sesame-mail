import { SendingModel, type Step } from './sendingModel'

interface Blocked {
  step: Step
  go: (alive: boolean) => void
}

interface Lane {
  blocked: Blocked | null
  done: boolean
  dead: boolean
  steps: number
  wake: (() => void) | null
}

export interface Crash {
  actor: string
  after: number
}

export type Actors = Record<string, () => Promise<unknown>>

export async function runInOrder(model: SendingModel, actors: Actors, choose: (options: string[]) => string, crash?: Crash, check?: () => void): Promise<void> {
  const lanes = new Map<string, Lane>(Object.keys(actors).map((name) => [name, { blocked: null, done: false, dead: false, steps: 0, wake: null }]))
  model.gate = (actor, step) => {
    const lane = lanes.get(actor)
    if (!lane) return Promise.resolve()
    if (lane.dead) return Promise.reject(new TypeError('Closed'))
    return new Promise<void>((resolve, reject) => {
      lane.blocked = { step, go: (alive) => (alive ? resolve() : reject(new TypeError('Closed'))) }
      lane.wake?.()
    })
  }
  const settled = (lane: Lane): Promise<void> => (lane.blocked || lane.done ? Promise.resolve() : new Promise((resolve) => (lane.wake = resolve)))
  for (const [name, lane] of lanes) {
    const finish = (): void => {
      lane.done = true
      lane.wake?.()
    }
    actors[name]().then(finish, finish)
    await settled(lane)
  }
  let last: { name: string; step: Step } | null = null
  const order = [...lanes.keys()]
  for (;;) {
    const waiting = order.filter((name) => lanes.get(name)?.blocked)
    if (!waiting.length) break
    const swaps = (name: string): boolean =>
      last !== null && last.step === 'read' && lanes.get(name)?.blocked?.step === 'read' && order.indexOf(name) < order.indexOf(last.name)
    const options = waiting.filter((name) => !swaps(name))
    if (!options.length) {
      last = null
      throw new Error('skip')
    }
    const name = choose(options)
    const lane = lanes.get(name) as Lane
    const { step, go } = lane.blocked as Blocked
    lane.blocked = null
    lane.wake = null
    if (crash?.actor === name && lane.steps === crash.after) lane.dead = true
    lane.steps += 1
    last = { name, step }
    go(!lane.dead)
    await settled(lane)
    check?.()
  }
  model.gate = null
}

export async function everyOrder(run: (choose: (options: string[]) => string) => Promise<void>): Promise<number> {
  let path: Array<{ index: number; of: number }> = []
  let runs = 0
  for (;;) {
    let depth = 0
    const trail: string[] = []
    try {
      await run((options) => {
        path[depth] ??= { index: 0, of: options.length }
        const picked = options[path[depth].index]
        depth += 1
        trail.push(picked)
        return picked
      })
      runs += 1
    } catch (err) {
      if (!(err instanceof Error) || err.message !== 'skip') throw new Error(`Order ${trail.join(' ')}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
    }
    path = path.slice(0, depth)
    while (path.length && path[path.length - 1].index + 1 >= path[path.length - 1].of) path.pop()
    if (!path.length) return runs
    path[path.length - 1].index += 1
  }
}

export async function randomOrders(count: number, seed: number, run: (choose: (options: string[]) => string) => Promise<void>): Promise<void> {
  let value = seed
  for (let index = 0; index < count; index += 1) {
    const trail: string[] = []
    try {
      await run((options) => {
        value = (value * 1103515245 + 12345) % 2147483648
        const picked = options[Math.floor((value / 2147483648) * options.length)]
        trail.push(picked)
        return picked
      })
    } catch (err) {
      if (!(err instanceof Error) || err.message !== 'skip') throw new Error(`Order ${trail.join(' ')}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
    }
  }
}
