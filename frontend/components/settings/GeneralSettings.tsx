"use client";

import BankAccountsSection from "@/components/settings/BankAccountsSection";
import CustomCategoriesSection from "@/components/settings/CustomCategoriesSection";

/** General tab: the account and category settings that used to be the whole
 * Ajustes page. */
export default function GeneralSettings() {
  return (
    <>
      <BankAccountsSection />
      <CustomCategoriesSection />
    </>
  );
}
