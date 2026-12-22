/**
 * Discord Webhook Client
 *
 * Sends formatted notifications to a Discord channel via webhooks.
 * Used for price alerts when a watched game hits a target price.
 */

import { getEffectiveConfig } from '../config';
import type { PriceRecurrence } from '../scoring/priceRecurrence';
import {
  LOW_DIGEST_GROUPS,
  LOW_DIGEST_GROUP_HEADINGS,
  formatRecurrenceLine,
  lowDigestHeading,
  recurrenceLineText,
  type LowDigestGroup,
} from '../scoring/recurrenceText';

interface DiscordEmbed {
  title: string;
  description?: string;
  url?: string;
  color?: number;
  fields?: Array<{
    name: string;
    value: string;
    inline?: boolean;
  }>;
  thumbnail?: {
    url: string;
  };
  footer?: {
    text: string;
  };
  timestamp?: string;
}

/**
 * Framing for a condensed multi-game embed: 'new' for a sale-day burst of
 * immediate new lows, 'daily' for the once-daily "Today's low prices" digest.
 */
export type AtlDigestKind = 'new' | 'daily';

/** One game line in a condensed digest embed. */
export interface DigestEmbedGame {
  title: string;
  currentPrice: number;
  regularPrice: number;
  discountPercent: number;
  store: string;
  storeUrl: string;
  /** Daily digest group; a missing group counts as too-short history. */
  group?: LowDigestGroup;
  /** Text after the price: "New low · was $X.XX", "2nd time near this price, last in Nov 2025", ... */
  detail?: string;
}

export class DiscordClient {
  /**
   * Get the webhook URL fresh from config (DB settings override env vars).
   * Read at send-time so changes in Settings take effect immediately.
   */
  private getWebhookUrl(): string {
    return getEffectiveConfig().discordWebhookUrl;
  }

  /**
   * Get the ops webhook URL. Falls back to main webhook if not configured.
   */
  private getOpsWebhookUrl(): string {
    const config = getEffectiveConfig();
    return config.discordOpsWebhookUrl || config.discordWebhookUrl;
  }

  /**
   * Send a raw webhook message to a specific URL.
   */
  private async sendToUrl(webhookUrl: string, content: string, embeds?: DiscordEmbed[]): Promise<boolean> {
    if (!webhookUrl) {
      console.warn('Discord webhook URL not configured, skipping notification');
      return false;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);

    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, embeds }),
        signal: controller.signal,
      });

      if (!response.ok) {
        // Status and a short body snippet only. The webhook URL is a secret and
        // must not appear in the log, including any path or token segment.
        const body = await response.text();
        console.error(`Discord webhook rejected: HTTP ${response.status} ${body.slice(0, 300)}`);
        return false;
      }

      return true;
    } catch (error) {
      console.error('Discord notification failed:', error);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Send a raw webhook message to the main (deals) channel.
   */
  async send(content: string, embeds?: DiscordEmbed[]): Promise<boolean> {
    return this.sendToUrl(this.getWebhookUrl(), content, embeds);
  }

  /**
   * Send a raw webhook message to the ops channel.
   */
  async sendToOps(content: string, embeds?: DiscordEmbed[]): Promise<boolean> {
    return this.sendToUrl(this.getOpsWebhookUrl(), content, embeds);
  }

  /**
   * Send a price alert notification.
   */
  async sendPriceAlert(game: {
    title: string;
    headerImageUrl?: string;
    currentPrice: number;
    regularPrice: number;
    historicalLow: number;
    discountPercent: number;
    store: string;
    storeUrl: string;
    dollarsPerHour?: number;
    /** Names the hours behind dollarsPerHour (purchaseBasisLabel). */
    dollarsPerHourBasis?: string;
    reviewDescription?: string;
    dealScore?: number;
    /** New low, repeat or not judgeable (priceRecurrence.ts), for the run's date. */
    recurrence?: PriceRecurrence | null;
    /** The snapshot's at-its-low flag; defaults to current price at or under the historical low. */
    atLow?: boolean;
  }): Promise<boolean> {
    const isFree = game.currentPrice === 0;
    // Only the shared classification may call a price new; a repeat or an
    // unjudgeable history never gets the new-low framing.
    const isNewLow = game.recurrence?.kind === 'new';
    const lowLine = isFree
      ? null
      : recurrenceLineText(formatRecurrenceLine(game.recurrence, game.atLow ?? game.currentPrice <= game.historicalLow));

    let prefix: string;
    let color: number;
    if (isFree) {
      prefix = '🎁 FREE GAME';
      color = 0x9333ea; // Purple for free
    } else if (isNewLow) {
      prefix = '🏆 New low';
      color = 0x22c55e; // Green for a new low
    } else {
      prefix = '💰 Deal Alert';
      color = 0xeab308; // Yellow otherwise
    }

    const embed: DiscordEmbed = {
      title: `${prefix}: ${game.title}`,
      description: lowLine ?? undefined,
      url: game.storeUrl,
      color,
      fields: [
        {
          name: 'Price',
          value: isFree
            ? `~~$${game.regularPrice.toFixed(2)}~~ → **FREE** (-100%)`
            : `~~$${game.regularPrice.toFixed(2)}~~ → **$${game.currentPrice.toFixed(2)}** (-${game.discountPercent}%)`,
          inline: true,
        },
        {
          name: 'Historical Low',
          value: `$${game.historicalLow.toFixed(2)}`,
          inline: true,
        },
        {
          name: 'Store',
          value: game.store,
          inline: true,
        },
      ],
      thumbnail: game.headerImageUrl ? { url: game.headerImageUrl } : undefined,
      footer: { text: 'Hoard - Game Deal Tracker' },
      timestamp: new Date().toISOString(),
    };

    // Add optional fields
    if (game.dollarsPerHour !== undefined) {
      embed.fields!.push({
        name: '$/Hour',
        value: game.dollarsPerHourBasis
          ? `$${game.dollarsPerHour.toFixed(2)}/hr (${game.dollarsPerHourBasis})`
          : `$${game.dollarsPerHour.toFixed(2)}/hr`,
        inline: true,
      });
    }

    if (game.reviewDescription) {
      embed.fields!.push({
        name: 'Reviews',
        value: game.reviewDescription,
        inline: true,
      });
    }

    if (game.dealScore !== undefined) {
      const rating = game.dealScore >= 85 ? 'Excellent' : game.dealScore >= 70 ? 'Great' : game.dealScore >= 55 ? 'Good' : 'Okay';
      embed.fields!.push({
        name: 'Deal Score',
        value: `${game.dealScore}/100 (${rating})`,
        inline: true,
      });
    }

    return this.send('', [embed]);
  }

  /**
   * Condense multiple games into compact embeds. `kind` selects the framing:
   * 'new' for a sale-day burst of immediate new lows, 'daily' (default) for the
   * once-daily "Today's low prices (N games)" digest, whose lines run in three
   * groups: new lows, then repeats, then games whose history is too short to judge.
   * Each embed is one message: Discord rejects a message over 10 embeds or 6,000
   * total embed characters, so a large digest is not sent as a single payload.
   * Returns true only when every chunk was accepted. A rejected chunk does not
   * stop the later chunks.
   */
  async sendAtlDigest(games: DigestEmbedGame[], kind: AtlDigestKind = 'daily'): Promise<boolean> {
    if (games.length === 0) return true;

    const MAX_DESCRIPTION_LENGTH = 4000;
    const gameLine = (game: DigestEmbedGame): string => {
      const price = game.currentPrice === 0
        ? '**FREE**'
        : `~~$${game.regularPrice.toFixed(2)}~~ **$${game.currentPrice.toFixed(2)}** (-${game.discountPercent}%)`;
      const detail = game.detail ? ` · ${game.detail}` : '';
      return `[${game.title}](${game.storeUrl}) — ${price} @ ${game.store}${detail}`;
    };
    const lines: string[] = [];
    if (kind === 'daily') {
      for (const group of LOW_DIGEST_GROUPS) {
        const inGroup = games.filter((g) => (g.group ?? 'too-short') === group);
        if (inGroup.length === 0) continue;
        lines.push(`**${LOW_DIGEST_GROUP_HEADINGS[group]}**`);
        for (const game of inGroup) lines.push(gameLine(game));
      }
    } else {
      for (const game of games) lines.push(gameLine(game));
    }

    // Chunk lines so each embed description stays within Discord's safe limit.
    const chunks: string[][] = [];
    let currentLines: string[] = [];
    let currentLength = 0;

    for (const line of lines) {
      if (currentLength + line.length + 1 > MAX_DESCRIPTION_LENGTH && currentLines.length > 0) {
        chunks.push(currentLines);
        currentLines = [];
        currentLength = 0;
      }
      currentLines.push(line);
      currentLength += line.length + 1; // +1 for newline
    }
    if (currentLines.length > 0) {
      chunks.push(currentLines);
    }

    // One message per chunk. A single message of many embeds is rejected once it
    // passes 10 embeds or 6,000 total embed characters.
    let allAccepted = true;
    for (let i = 0; i < chunks.length; i++) {
      const embed = this.buildDigestEmbed(
        chunks[i],
        games.length,
        kind,
        chunks.length > 1 ? i + 1 : undefined,
        chunks.length > 1 ? chunks.length : undefined,
      );
      const accepted = await this.send('', [embed]);
      if (!accepted) allAccepted = false;
    }

    return allAccepted;
  }

  private buildDigestEmbed(lines: string[], totalCount: number, kind: AtlDigestKind, part?: number, totalParts?: number): DiscordEmbed {
    const suffix = part && totalParts ? ` (part ${part}/${totalParts})` : '';
    if (kind === 'new') {
      return {
        title: `New lows (${totalCount} game${totalCount === 1 ? '' : 's'})${suffix}`,
        description: lines.join('\n'),
        // Green matches the new-low accent in sendPriceAlert.
        color: 0x22c55e,
        footer: { text: 'Hoard — Each of these games just dropped below every earlier tracked price' },
        timestamp: new Date().toISOString(),
      };
    }
    return {
      title: `${lowDigestHeading(totalCount)}${suffix}`,
      description: lines.join('\n'),
      // Gray marks the lower-signal daily roundup.
      color: 0x6b7280,
      footer: { text: 'Hoard — New lows first, then repeats, then games whose history is too short to judge' },
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Condense a batch of newly-purchased games into a single price-paid nudge embed.
   * Mirrors sendAtlDigest: N captures from one library sync collapse into ONE embed
   * (one line per game with its last-tracked price), never one ping per game. A single
   * capture reads naturally ("You may have bought a game") rather than "1 game".
   */
  async sendPricePaidSuggestion(games: Array<{
    gameId: number;
    title: string;
    suggested: number;
    asOf: string;
  }>): Promise<boolean> {
    if (games.length === 0) return true;

    const MAX_DESCRIPTION_LENGTH = 4000;
    const lines: string[] = games.map(
      (g) => `**${g.title}** — last tracked at ~$${g.suggested.toFixed(2)} (${g.asOf})`,
    );

    // Chunk into multiple embeds if the description exceeds Discord's safe limit.
    const chunks: string[][] = [];
    let currentLines: string[] = [];
    let currentLength = 0;
    for (const line of lines) {
      if (currentLength + line.length + 1 > MAX_DESCRIPTION_LENGTH && currentLines.length > 0) {
        chunks.push(currentLines);
        currentLines = [];
        currentLength = 0;
      }
      currentLines.push(line);
      currentLength += line.length + 1; // +1 for newline
    }
    if (currentLines.length > 0) {
      chunks.push(currentLines);
    }

    const embeds: DiscordEmbed[] = chunks.map((chunk, i) =>
      this.buildPricePaidEmbed(chunk, games.length, chunks.length > 1 ? i + 1 : undefined, chunks.length > 1 ? chunks.length : undefined),
    );

    return this.send('', embeds);
  }

  private buildPricePaidEmbed(lines: string[], totalCount: number, part?: number, totalParts?: number): DiscordEmbed {
    const suffix = part && totalParts ? ` (part ${part}/${totalParts})` : '';
    const headline =
      totalCount === 1
        ? 'You may have bought a game — was it for around this price?'
        : `You may have bought ${totalCount} games — were they around these prices?`;
    return {
      title: `${headline}${suffix}`,
      description: lines.join('\n'),
      // Blue — a transactional nudge, distinct from the green/gray ATL digests.
      color: 0x3b82f6,
      footer: { text: 'Hoard — Confirm or update each price to unlock realized $/hr' },
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Send an operational alert (sync failures, startup, etc.).
   */
  async sendOperationalAlert(alert: {
    title: string;
    description: string;
    color?: number;
    fields?: Array<{ name: string; value: string; inline?: boolean }>;
  }): Promise<boolean> {
    const embed: DiscordEmbed = {
      title: alert.title,
      description: alert.description,
      color: alert.color ?? 0xef4444, // Red by default
      fields: alert.fields,
      footer: { text: 'Hoard - Operations' },
      timestamp: new Date().toISOString(),
    };

    return this.sendToOps('', [embed]);
  }

  /**
   * Send a release notification when a tracked game launches.
   */
  async sendReleaseNotification(game: {
    title: string;
    steamAppId: number;
    headerImageUrl?: string;
    releaseDate?: string;
    reviewDescription?: string;
  }): Promise<boolean> {
    const storeUrl = `https://store.steampowered.com/app/${game.steamAppId}`;

    const embed: DiscordEmbed = {
      title: `🎮 Released: ${game.title}`,
      description: `**${game.title}** is now available!`,
      url: storeUrl,
      color: 0x3b82f6, // Blue for releases
      fields: [
        {
          name: 'Store Page',
          value: `[Steam](${storeUrl})`,
          inline: true,
        },
      ],
      thumbnail: game.headerImageUrl ? { url: game.headerImageUrl } : undefined,
      footer: { text: 'Hoard - Game Deal Tracker' },
      timestamp: new Date().toISOString(),
    };

    if (game.releaseDate) {
      embed.fields!.push({
        name: 'Release Date',
        value: game.releaseDate,
        inline: true,
      });
    }

    if (game.reviewDescription) {
      embed.fields!.push({
        name: 'Reviews',
        value: game.reviewDescription,
        inline: true,
      });
    }

    return this.send('', [embed]);
  }

  /**
   * Send a notification when a game leaves Early Access (1.0 launch).
   * Same shape as sendReleaseNotification but distinct title + color so the
   * two events are easy to tell apart in Discord.
   */
  async sendEarlyAccessGraduation(game: {
    title: string;
    steamAppId: number;
    headerImageUrl?: string;
    reviewDescription?: string;
  }): Promise<boolean> {
    const storeUrl = `https://store.steampowered.com/app/${game.steamAppId}`;

    const embed: DiscordEmbed = {
      title: `🎉 Out of Early Access: ${game.title}`,
      description: `**${game.title}** has graduated from Early Access.`,
      url: storeUrl,
      color: 0x10b981, // Emerald — distinct from blue release and green ATL
      fields: [
        {
          name: 'Store Page',
          value: `[Steam](${storeUrl})`,
          inline: true,
        },
      ],
      thumbnail: game.headerImageUrl ? { url: game.headerImageUrl } : undefined,
      footer: { text: 'Hoard - Game Deal Tracker' },
      timestamp: new Date().toISOString(),
    };

    if (game.reviewDescription) {
      embed.fields!.push({
        name: 'Reviews',
        value: game.reviewDescription,
        inline: true,
      });
    }

    return this.send('', [embed]);
  }

  /**
   * Send a backup status notification.
   * Only sends on failure by default to avoid notification fatigue.
   */
  async sendBackupNotification(result: {
    success: boolean;
    fileSize?: number;
    error?: string;
    backupCount?: number;
  }): Promise<boolean> {
    if (result.success) {
      // Skip success notifications — only failures are worth alerting
      return true;
    }

    const embed: DiscordEmbed = {
      title: '\u26a0\ufe0f Backup Failed',
      description: result.error || 'Unknown error during database backup',
      color: 0xef4444, // Red
      fields: [],
      footer: { text: 'Hoard - Operations' },
      timestamp: new Date().toISOString(),
    };

    return this.sendToOps('', [embed]);
  }
}

// Singleton instance
let discordClient: DiscordClient | null = null;

export function getDiscordClient(): DiscordClient {
  if (!discordClient) {
    discordClient = new DiscordClient();
  }
  return discordClient;
}
