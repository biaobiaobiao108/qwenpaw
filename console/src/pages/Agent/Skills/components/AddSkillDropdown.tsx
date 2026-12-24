import { Button } from "@agentscope-ai/design";
import { Dropdown } from "antd";
import type { MenuProps } from "antd";
import {
  Download as DownloadOutlined,
  Import as ImportOutlined,
  Plus as PlusOutlined,
  Upload as UploadOutlined,
} from "lucide-react";
import { useTranslation } from "react-i18next";

interface AddSkillDropdownProps {
  onCreate: () => void;
  /** Skills page only — omitted on the pool page (it IS the pool). */
  onFromPool?: () => void;
  onUploadZip: () => void;
  onFromUrl: () => void;
  uploading?: boolean;
}

/**
 * Single entry point for every way of adding a skill: create, pull from the
 * skill pool, upload a zip, or import from a hub URL.
 */
export function AddSkillDropdown({
  onCreate,
  onFromPool,
  onUploadZip,
  onFromUrl,
  uploading,
}: AddSkillDropdownProps) {
  const { t } = useTranslation();

  const items: MenuProps["items"] = [
    {
      key: "create",
      label: t("skills.createSkill"),
      icon: <PlusOutlined size="1em" />,
      onClick: onCreate,
    },
    ...(onFromPool
      ? [
          {
            key: "from-pool",
            label: (
              <span data-settings-target="skills.downloadFromPool">
                {t("skills.downloadFromPool")}
              </span>
            ),
            icon: <DownloadOutlined size="1em" />,
            onClick: onFromPool,
          },
        ]
      : []),
    {
      key: "upload-zip",
      label: (
        <span data-settings-target="skills.uploadZip">
          {t("skills.uploadZip")}
        </span>
      ),
      icon: <UploadOutlined size="1em" />,
      disabled: uploading,
      onClick: onUploadZip,
    },
    {
      key: "from-url",
      label: (
        <span data-settings-target="skills.importHub">
          {t("skills.importHub")}
        </span>
      ),
      icon: <ImportOutlined size="1em" />,
      onClick: onFromUrl,
    },
    { type: "divider" },
  ];

  return (
    <Dropdown menu={{ items }} trigger={["click"]} placement="bottomRight">
      <Button
        data-settings-open="skill-add"
        type="primary"
        icon={<PlusOutlined size="1em" />}
        loading={uploading}
      >
        {t("skills.addSkill")}
      </Button>
    </Dropdown>
  );
}
