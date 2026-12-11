const LOAN_TYPES = ["Home Loan", "Loan Against Property (LAP)"] as const;

const BANKS = [
  "HDFC Bank",
  "ICICI Bank",
  "SBI",
  "Axis Bank",
  "PNB / PNB Housing",
  "LIC Housing Finance",
  "Bajaj Housing Finance",
  "Tata Capital",
  "Piramal Finance",
  "Aavas Financiers",
  "AU Small Finance Bank",
  "Cholamandalam",
] as const;

const ACCEPTED_BALANCES = ["₹15–25 Lakh", "₹25–50 Lakh", "₹50 Lakh–₹1 Crore", "Above ₹1 Crore"] as const;
const RATES = ["Below 9%", "9–9.75%", "9.75–10.50%", "10.50–12%", "Above 12%", "Not Sure"] as const;
const TOPUPS = ["No, Only Rate Reduction", "Yes, ₹5–10 Lakh", "Yes, ₹10–25 Lakh", "Yes, Above ₹25 Lakh"] as const;
const ACCEPTED_EMI = ["12–24 Months", "2–5 Years", "More than 5 Years"] as const;
const ZERO_BOUNCE = "All EMIs Paid on Time (0 Bounces)";
const ONE_BOUNCE = "1 Late Payment / Bounce";
const EMPLOYMENT = [
  "Salaried (Bank Account Transfer)",
  "Salaried (Cash / Cheque)",
  "Self-Employed / Business",
] as const;
const ACCEPTED_INCOME = ["₹35,000–₹60,000", "₹60,000–₹1 Lakh", "Above ₹1 Lakh"] as const;

function includesValue<T extends string>(list: readonly T[], value: string): value is T {
  return (list as readonly string[]).includes(value);
}

function noteValue(notes: string, label: string): string {
  const prefix = `${label}: `;
  const line = notes.split("\n").find((row) => row.startsWith(prefix));
  return line ? line.slice(prefix.length).trim() : "";
}

export function prepareBalanceTransferLead(
  notes: string | undefined,
  pincode: string,
): { ok: true; notes: string } | { ok: false; message: string } {
  const pin = String(pincode ?? "").replace(/\D/g, "");
  if (!/^\d{6}$/.test(pin)) return { ok: false, message: "Enter a 6-digit pincode." };

  const raw = String(notes ?? "").trim();
  if (!raw) return { ok: false, message: "Balance transfer details are incomplete." };

  const loanType = noteValue(raw, "Existing loan type");
  if (!includesValue(LOAN_TYPES, loanType)) return { ok: false, message: "Select your existing loan type." };

  const bank = noteValue(raw, "Current bank / NBFC");
  if (bank.length < 2 || bank.length > 80 || bank === "Other Bank / NBFC") {
    return { ok: false, message: "Select your current bank or NBFC." };
  }
  if (!includesValue(BANKS, bank) && !/^[A-Za-z0-9][A-Za-z0-9 .&/'()-]{1,79}$/.test(bank)) {
    return { ok: false, message: "Enter the bank or NBFC name." };
  }

  const balance = noteValue(raw, "Outstanding loan amount");
  if (balance === "Below ₹15 Lakh") return { ok: false, message: "Minimum remaining loan balance is ₹15 lakh." };
  if (!includesValue(ACCEPTED_BALANCES, balance)) return { ok: false, message: "Select the outstanding loan amount." };

  const rate = noteValue(raw, "Current interest rate");
  if (!includesValue(RATES, rate)) return { ok: false, message: "Select the current interest rate." };

  const topup = noteValue(raw, "Top-up requirement");
  if (!includesValue(TOPUPS, topup)) return { ok: false, message: "Select your top-up requirement." };

  const emiDuration = noteValue(raw, "EMI duration");
  if (emiDuration === "Less than 12 Months") {
    return { ok: false, message: "At least 12 months of EMIs must already be paid." };
  }
  if (!includesValue(ACCEPTED_EMI, emiDuration)) return { ok: false, message: "Select how long you have been paying the EMI." };

  const emiTrack = noteValue(raw, "EMI payment track");
  if (emiTrack === "2 or More Late Payments / Bounces") {
    return { ok: false, message: "2 or more late payments or bounces do not meet the minimum eligibility." };
  }
  if (emiTrack !== ZERO_BOUNCE && emiTrack !== ONE_BOUNCE) {
    return { ok: false, message: "Select your EMI payment track." };
  }

  const employment = noteValue(raw, "Employment type");
  if (!includesValue(EMPLOYMENT, employment)) return { ok: false, message: "Select your employment type." };

  const income = noteValue(raw, "Monthly income");
  if (income === "Below ₹35,000") return { ok: false, message: "Minimum monthly income is ₹35,000." };
  if (!includesValue(ACCEPTED_INCOME, income)) return { ok: false, message: "Select your monthly income." };

  const notedPin = noteValue(raw, "Property pincode");
  if (notedPin !== pin) return { ok: false, message: "Enter a 6-digit pincode." };

  const quality = emiTrack === ZERO_BOUNCE ? "Qualified Lead" : "Manual Review";
  const savings = noteValue(raw, "Indicative savings").slice(0, 300);
  const lines = [
    `Existing loan type: ${loanType}`,
    `Current bank / NBFC: ${bank}`,
    `Outstanding loan amount: ${balance}`,
    `Current interest rate: ${rate}`,
    `Top-up requirement: ${topup}`,
    `EMI duration: ${emiDuration}`,
    `EMI payment track: ${emiTrack}`,
    `Employment type: ${employment}`,
    `Monthly income: ${income}`,
    `Property pincode: ${pin}`,
    `Lead quality: ${quality}`,
    ...(savings ? [`Indicative savings: ${savings}`] : []),
  ];
  return { ok: true, notes: lines.join("\n") };
}
