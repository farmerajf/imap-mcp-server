import type { AddressObject, ParsedMail } from "mailparser";

/** Bare email addresses in a parsed header, with address groups expanded. */
export function addressList(field: AddressObject | AddressObject[] | undefined): string[] {
  if (!field) return [];
  return (Array.isArray(field) ? field : [field])
    .flatMap((f) => f.value)
    .flatMap((entry) => entry.group ?? [entry])
    .map((entry) => entry.address)
    .filter((address): address is string => Boolean(address));
}

/** Drop case-insensitive duplicates. */
export function uniqueAddresses(list: string[]): string[] {
  return [...new Map(list.map((a) => [a.trim().toLowerCase(), a.trim()])).values()];
}

/** The entry in the list that is this address, ignoring case. */
export function findAddress(list: string[], address: string): string | undefined {
  const wanted = address.trim().toLowerCase();
  return list.find((a) => a.toLowerCase() === wanted);
}

/** Everyone a message is addressed to: To, CC and BCC. */
export function allRecipients(mail: ParsedMail): string[] {
  return uniqueAddresses([
    ...addressList(mail.to),
    ...addressList(mail.cc),
    ...addressList(mail.bcc),
  ]);
}

export function isValidAddress(address: string): boolean {
  return address.length <= 254 && /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+$/.test(address);
}
