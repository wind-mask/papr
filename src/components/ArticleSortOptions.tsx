import { useTranslation } from "react-i18next";

export default function ArticleSortOptions() {
  const { t } = useTranslation();
  return (
    <>
      <option value="newest">{t("articleList.newestFirst")}</option>
      <option value="oldest">{t("articleList.oldestFirst")}</option>
      <option value="triageDesc">{t("articleList.triageDesc")}</option>
      <option value="triageAsc">{t("articleList.triageAsc")}</option>
    </>
  );
}
