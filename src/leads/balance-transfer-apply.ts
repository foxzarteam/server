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

export type BalanceTransferInput = {
  loanType?: string;
  bank?: string;
  balance?: string;
  rate?: string;
  topup?: string;
  emiDuration?: string;
  emiTrack?: string;
  employment?: string;
  income?: string;
};

export type BalanceTransferForm = {
  loanType: string;
  bank: string;
  balance: string;
  rate: string;
  topup: string;
  emiDuration: string;
  emiTrack: string;
  employment: string;
  income: string;
  leadQuality: "Qualified Lead" | "Manual Review";
};

export function prepareBalanceTransferLead(
  input: BalanceTransferInput,
  pincode: string,
): { ok: true; form: BalanceTransferForm } | { ok: false; message: string } {
  const pin = String(pincode ?? "").replace(/\D/g, "");
  if (!/^[1-9][0-9]{5}$/.test(pin)) return { ok: false, message: "Enter a valid 6-digit Indian pincode." };

  const loanType = String(input.loanType ?? "").trim();
  if (!includesValue(LOAN_TYPES, loanType)) return { ok: false, message: "Select your existing loan type." };

  const bank = String(input.bank ?? "").trim();
  if (bank.length < 2 || bank.length > 80 || bank === "Other Bank / NBFC") {
    return { ok: false, message: "Select your current bank or NBFC." };
  }
  if (!includesValue(BANKS, bank) && !/^[A-Za-z0-9][A-Za-z0-9 .&/'()-]{1,79}$/.test(bank)) {
    return { ok: false, message: "Enter the bank or NBFC name." };
  }

  const balance = String(input.balance ?? "").trim();
  if (balance === "Below ₹15 Lakh") return { ok: false, message: "Minimum remaining loan balance is ₹15 lakh." };
  if (!includesValue(ACCEPTED_BALANCES, balance)) return { ok: false, message: "Select the outstanding loan amount." };

  const rate = String(input.rate ?? "").trim();
  if (!includesValue(RATES, rate)) return { ok: false, message: "Select the current interest rate." };

  const topup = String(input.topup ?? "").trim();
  if (!includesValue(TOPUPS, topup)) return { ok: false, message: "Select your top-up requirement." };

  const emiDuration = String(input.emiDuration ?? "").trim();
  if (emiDuration === "Less than 12 Months") {
    return { ok: false, message: "At least 12 months of EMIs must already be paid." };
  }
  if (!includesValue(ACCEPTED_EMI, emiDuration)) return { ok: false, message: "Select how long you have been paying the EMI." };

  const emiTrack = String(input.emiTrack ?? "").trim();
  if (emiTrack === "2 or More Late Payments / Bounces") {
    return { ok: false, message: "2 or more late payments or bounces do not meet the minimum eligibility." };
  }
  if (emiTrack !== ZERO_BOUNCE && emiTrack !== ONE_BOUNCE) {
    return { ok: false, message: "Select your EMI payment track." };
  }

  const employment = String(input.employment ?? "").trim();
  if (!includesValue(EMPLOYMENT, employment)) return { ok: false, message: "Select your employment type." };

  const income = String(input.income ?? "").trim();
  if (income === "Below ₹35,000") return { ok: false, message: "Minimum monthly income is ₹35,000." };
  if (!includesValue(ACCEPTED_INCOME, income)) return { ok: false, message: "Select your monthly income." };

  return {
    ok: true,
    form: {
      loanType,
      bank,
      balance,
      rate,
      topup,
      emiDuration,
      emiTrack,
      employment,
      income,
      leadQuality: emiTrack === ZERO_BOUNCE ? "Qualified Lead" : "Manual Review",
    },
  };
}
