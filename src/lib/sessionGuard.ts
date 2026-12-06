export class SessionGuard {
  private generation = 0

  snapshot(): number {
    return this.generation
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation
  }

  invalidate(): void {
    this.generation += 1
  }
}
