export type TabNews = 'locked' | 'signed-out'

const CHANNEL = 'sesame-mail'
const NEWS: readonly TabNews[] = ['locked', 'signed-out']

export class OpenTabs {
  private readonly channel: BroadcastChannel | null

  constructor(onNews: (news: TabNews) => void) {
    this.channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL)
    if (this.channel) {
      this.channel.onmessage = (event: MessageEvent<unknown>) => {
        const news = NEWS.find((item) => item === event.data)
        if (news) onNews(news)
      }
    }
  }

  tell(news: TabNews): void {
    this.channel?.postMessage(news)
  }

  close(): void {
    this.channel?.close()
  }
}
