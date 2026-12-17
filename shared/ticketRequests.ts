/**
 * Ticket choices are saved as option values, not labels. The current MANAR
 * options include "6+" (labelled "6 tickets") and "10_tickets_max_to_request".
 * Missing or unusable quantities must never produce invented or negative seats.
 */
export function getTicketCountFromFormData(
  data: Record<string, unknown> | null | undefined,
  ticketFieldId?: string,
): number {
  if (!data) return 0;
  const raw = ticketFieldId ? data[ticketFieldId] : data.ticket_count ?? data.tickets ?? data.num_tickets;
  if (typeof raw !== "string" && typeof raw !== "number") return 0;
  const digits = /^(\d+)(?:\+|[\s_-]+tickets?\b.*|_tickets?_.*)?$/i.exec(String(raw).trim());
  const count = digits ? Number(digits[1]) : 0;
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}
