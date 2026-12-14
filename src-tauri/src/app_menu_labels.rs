//! macOS 应用菜单（`app_menu`）上的文字，按应用语言取。
//!
//! 菜单只在 macOS 上搭，这张表抽出来不依赖平台，好在 Linux 上测。
//! 系统自带的那些项（关于、隐藏、退出、拷贝……）不传文字时，菜单库给的是英文，
//! 所以这里一并给出；带 `{app}` 的换成应用名。

use crate::models::system::AppLocale;

pub(crate) struct AppMenuLabels {
    pub about: &'static str,
    pub services: &'static str,
    pub hide: &'static str,
    pub hide_others: &'static str,
    pub quit: &'static str,
    pub file: &'static str,
    pub close: &'static str,
    pub edit: &'static str,
    pub undo: &'static str,
    pub redo: &'static str,
    pub cut: &'static str,
    pub copy: &'static str,
    pub paste: &'static str,
    pub select_all: &'static str,
    pub view: &'static str,
    pub fullscreen: &'static str,
    pub window: &'static str,
    pub open_local_workspace: &'static str,
    pub minimize: &'static str,
    pub zoom: &'static str,
    pub close_window: &'static str,
    pub help: &'static str,
}

/// `about`、`hide`、`quit` 里的 `{app}` 换成应用名。
pub(crate) fn with_app_name(label: &str, app_name: &str) -> String {
    label.replace("{app}", app_name)
}

pub(crate) fn app_menu_labels_for(locale: AppLocale) -> AppMenuLabels {
    match locale {
        AppLocale::ZhCn => AppMenuLabels {
            about: "关于 {app}",
            services: "服务",
            hide: "隐藏 {app}",
            hide_others: "隐藏其他",
            quit: "退出 {app}",
            file: "文件",
            close: "关闭",
            edit: "编辑",
            undo: "撤销",
            redo: "重做",
            cut: "剪切",
            copy: "拷贝",
            paste: "粘贴",
            select_all: "全选",
            view: "显示",
            fullscreen: "切换全屏",
            window: "窗口",
            open_local_workspace: "打开本机工作区",
            minimize: "最小化",
            zoom: "缩放",
            close_window: "关闭窗口",
            help: "帮助",
        },
        AppLocale::ZhTw => AppMenuLabels {
            about: "關於 {app}",
            services: "服務",
            hide: "隱藏 {app}",
            hide_others: "隱藏其他",
            quit: "結束 {app}",
            file: "檔案",
            close: "關閉",
            edit: "編輯",
            undo: "還原",
            redo: "重做",
            cut: "剪下",
            copy: "拷貝",
            paste: "貼上",
            select_all: "全選",
            view: "顯示方式",
            fullscreen: "切換全螢幕",
            window: "視窗",
            open_local_workspace: "打開本機工作區",
            minimize: "最小化",
            zoom: "縮放",
            close_window: "關閉視窗",
            help: "輔助說明",
        },
        AppLocale::Ja => AppMenuLabels {
            about: "{app} について",
            services: "サービス",
            hide: "{app} を非表示",
            hide_others: "ほかを非表示",
            quit: "{app} を終了",
            file: "ファイル",
            close: "閉じる",
            edit: "編集",
            undo: "取り消す",
            redo: "やり直す",
            cut: "カット",
            copy: "コピー",
            paste: "ペースト",
            select_all: "すべてを選択",
            view: "表示",
            fullscreen: "フルスクリーンを切り替える",
            window: "ウインドウ",
            open_local_workspace: "ローカルワークスペースを開く",
            minimize: "しまう",
            zoom: "拡大/縮小",
            close_window: "ウインドウを閉じる",
            help: "ヘルプ",
        },
        AppLocale::Ko => AppMenuLabels {
            about: "{app}에 관하여",
            services: "서비스",
            hide: "{app} 가리기",
            hide_others: "기타 가리기",
            quit: "{app} 종료",
            file: "파일",
            close: "닫기",
            edit: "편집",
            undo: "실행 취소",
            redo: "실행 복귀",
            cut: "오려두기",
            copy: "복사하기",
            paste: "붙여넣기",
            select_all: "전체 선택",
            view: "보기",
            fullscreen: "전체 화면 전환",
            window: "윈도우",
            open_local_workspace: "로컬 워크스페이스 열기",
            minimize: "최소화",
            zoom: "확대/축소",
            close_window: "윈도우 닫기",
            help: "도움말",
        },
        AppLocale::Es => AppMenuLabels {
            about: "Acerca de {app}",
            services: "Servicios",
            hide: "Ocultar {app}",
            hide_others: "Ocultar otros",
            quit: "Salir de {app}",
            file: "Archivo",
            close: "Cerrar",
            edit: "Edición",
            undo: "Deshacer",
            redo: "Rehacer",
            cut: "Cortar",
            copy: "Copiar",
            paste: "Pegar",
            select_all: "Seleccionar todo",
            view: "Visualización",
            fullscreen: "Alternar pantalla completa",
            window: "Ventana",
            open_local_workspace: "Abrir el área de trabajo local",
            minimize: "Minimizar",
            zoom: "Zoom",
            close_window: "Cerrar ventana",
            help: "Ayuda",
        },
        AppLocale::De => AppMenuLabels {
            about: "Über {app}",
            services: "Dienste",
            hide: "{app} ausblenden",
            hide_others: "Andere ausblenden",
            quit: "{app} beenden",
            file: "Ablage",
            close: "Schließen",
            edit: "Bearbeiten",
            undo: "Widerrufen",
            redo: "Wiederholen",
            cut: "Ausschneiden",
            copy: "Kopieren",
            paste: "Einsetzen",
            select_all: "Alles auswählen",
            view: "Darstellung",
            fullscreen: "Vollbild ein/aus",
            window: "Fenster",
            open_local_workspace: "Lokalen Arbeitsbereich öffnen",
            minimize: "Im Dock ablegen",
            zoom: "Zoomen",
            close_window: "Fenster schließen",
            help: "Hilfe",
        },
        AppLocale::Fr => AppMenuLabels {
            about: "À propos de {app}",
            services: "Services",
            hide: "Masquer {app}",
            hide_others: "Masquer les autres",
            quit: "Quitter {app}",
            file: "Fichier",
            close: "Fermer",
            edit: "Édition",
            undo: "Annuler",
            redo: "Rétablir",
            cut: "Couper",
            copy: "Copier",
            paste: "Coller",
            select_all: "Tout sélectionner",
            view: "Présentation",
            fullscreen: "Activer/désactiver le plein écran",
            window: "Fenêtre",
            open_local_workspace: "Ouvrir l'espace de travail local",
            minimize: "Placer dans le Dock",
            zoom: "Réduire/agrandir",
            close_window: "Fermer la fenêtre",
            help: "Aide",
        },
        AppLocale::Pt => AppMenuLabels {
            about: "Sobre o {app}",
            services: "Serviços",
            hide: "Ocultar {app}",
            hide_others: "Ocultar Outros",
            quit: "Encerrar {app}",
            file: "Arquivo",
            close: "Fechar",
            edit: "Editar",
            undo: "Desfazer",
            redo: "Refazer",
            cut: "Recortar",
            copy: "Copiar",
            paste: "Colar",
            select_all: "Selecionar Tudo",
            view: "Visualizar",
            fullscreen: "Alternar tela cheia",
            window: "Janela",
            open_local_workspace: "Abrir área de trabalho local",
            minimize: "Minimizar",
            zoom: "Zoom",
            close_window: "Fechar Janela",
            help: "Ajuda",
        },
        AppLocale::Ar => AppMenuLabels {
            about: "حول {app}",
            services: "الخدمات",
            hide: "إخفاء {app}",
            hide_others: "إخفاء الآخرين",
            quit: "إنهاء {app}",
            file: "ملف",
            close: "إغلاق",
            edit: "تحرير",
            undo: "تراجع",
            redo: "إعادة",
            cut: "قص",
            copy: "نسخ",
            paste: "لصق",
            select_all: "تحديد الكل",
            view: "عرض",
            fullscreen: "تبديل ملء الشاشة",
            window: "نافذة",
            open_local_workspace: "فتح مساحة العمل المحلية",
            minimize: "تصغير",
            zoom: "تكبير/تصغير",
            close_window: "إغلاق النافذة",
            help: "مساعدة",
        },
        AppLocale::En => AppMenuLabels {
            about: "About {app}",
            services: "Services",
            hide: "Hide {app}",
            hide_others: "Hide Others",
            quit: "Quit {app}",
            file: "File",
            close: "Close",
            edit: "Edit",
            undo: "Undo",
            redo: "Redo",
            cut: "Cut",
            copy: "Copy",
            paste: "Paste",
            select_all: "Select All",
            view: "View",
            fullscreen: "Toggle Full Screen",
            window: "Window",
            open_local_workspace: "Open Local Workspace",
            minimize: "Minimize",
            zoom: "Zoom",
            close_window: "Close Window",
            help: "Help",
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // #2936：切到简体中文后，菜单栏要跟着变成中文
    #[test]
    fn simplified_chinese_menu_is_chinese() {
        let labels = app_menu_labels_for(AppLocale::ZhCn);
        assert_eq!(labels.file, "文件");
        assert_eq!(labels.edit, "编辑");
        assert_eq!(labels.view, "显示");
        assert_eq!(labels.window, "窗口");
        assert_eq!(labels.help, "帮助");
        assert_eq!(labels.copy, "拷贝");
        assert_eq!(with_app_name(labels.quit, "dodoer"), "退出 dodoer");
    }

    #[test]
    fn english_keeps_the_usual_titles() {
        let labels = app_menu_labels_for(AppLocale::En);
        assert_eq!(labels.file, "File");
        assert_eq!(labels.open_local_workspace, "Open Local Workspace");
        assert_eq!(with_app_name(labels.about, "dodoer"), "About dodoer");
    }

    // 每种语言的应用名占位都在，换完不会留下 `{app}`
    #[test]
    fn every_locale_names_the_app() {
        for locale in [
            AppLocale::En,
            AppLocale::ZhCn,
            AppLocale::ZhTw,
            AppLocale::Ja,
            AppLocale::Ko,
            AppLocale::Es,
            AppLocale::De,
            AppLocale::Fr,
            AppLocale::Pt,
            AppLocale::Ar,
        ] {
            let labels = app_menu_labels_for(locale);
            for label in [labels.about, labels.hide, labels.quit] {
                assert!(label.contains("{app}"), "{locale:?}: {label}");
                assert!(!with_app_name(label, "dodoer").contains("{app}"));
            }
        }
    }
}
