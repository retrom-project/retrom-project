#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    HWND hwnd;
    RECT rc;
    int area;
    int min_w;
    int min_h;
} BestWindow;

static BOOL CALLBACK enum_best_cb(HWND hwnd, LPARAM lp) {
    BestWindow *best = (BestWindow *)lp;
    if (!IsWindowVisible(hwnd)) {
        return TRUE;
    }
    RECT rc;
    if (!GetClientRect(hwnd, &rc)) {
        return TRUE;
    }
    int w = rc.right - rc.left;
    int h = rc.bottom - rc.top;
    if (w < best->min_w || h < best->min_h) {
        return TRUE;
    }
    int area = w * h;
    if (area > best->area) {
        best->hwnd = hwnd;
        best->rc = rc;
        best->area = area;
    }
    return TRUE;
}

static BOOL CALLBACK enum_list_cb(HWND hwnd, LPARAM lp) {
    (void)lp;
    if (!IsWindowVisible(hwnd)) {
        return TRUE;
    }
    RECT rc;
    if (!GetClientRect(hwnd, &rc)) {
        return TRUE;
    }
    int w = rc.right - rc.left;
    int h = rc.bottom - rc.top;
    if (w <= 0 || h <= 0) {
        return TRUE;
    }
    POINT pt = {0, 0};
    ClientToScreen(hwnd, &pt);
    WCHAR wtitle[256];
    char title[512];
    wtitle[0] = 0;
    title[0] = 0;
    GetWindowTextW(hwnd, wtitle, 256);
    WideCharToMultiByte(CP_UTF8, 0, wtitle, -1, title, sizeof(title), NULL, NULL);
    printf("WIN 0x%p %ld %ld %d %d %s\n", (void *)hwnd, pt.x, pt.y, w, h, title);
    return TRUE;
}

static int find_main_window(int min_w, int min_h, HWND *out_hwnd, POINT *out_pt, int *out_w, int *out_h) {
    BestWindow best;
    memset(&best, 0, sizeof(best));
    best.min_w = min_w;
    best.min_h = min_h;
    EnumWindows(enum_best_cb, (LPARAM)&best);
    if (!best.hwnd) {
        return 0;
    }
    POINT pt = {0, 0};
    ClientToScreen(best.hwnd, &pt);
    *out_hwnd = best.hwnd;
    *out_pt = pt;
    *out_w = best.rc.right - best.rc.left;
    *out_h = best.rc.bottom - best.rc.top;
    return 1;
}

static void do_click_screen(int sx, int sy, DWORD down_flag, DWORD up_flag) {
    SetCursorPos(sx, sy);
    Sleep(40);
    mouse_event(down_flag, 0, 0, 0, 0);
    Sleep(60);
    mouse_event(up_flag, 0, 0, 0, 0);
}

int main(int argc, char **argv) {
    const char *cmd = (argc >= 2) ? argv[1] : "rect";

    if (strcmp(cmd, "windows") == 0) {
        EnumWindows(enum_list_cb, 0);
        return 0;
    }
    if (strcmp(cmd, "rawkey") == 0 && argc >= 3) {
        BYTE vk = (BYTE)atoi(argv[2]);
        keybd_event(vk, 0, 0, 0);
        Sleep(50);
        keybd_event(vk, 0, KEYEVENTF_KEYUP, 0);
        return 0;
    }
    if (strcmp(cmd, "rawclick") == 0 && argc >= 4) {
        do_click_screen(atoi(argv[2]), atoi(argv[3]), MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP);
        return 0;
    }
    if (strcmp(cmd, "rawrclick") == 0 && argc >= 4) {
        do_click_screen(atoi(argv[2]), atoi(argv[3]), MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP);
        return 0;
    }

    int min_w = 320;
    int min_h = 240;
    if (strcmp(cmd, "rect") == 0 && argc >= 4) {
        min_w = atoi(argv[2]);
        min_h = atoi(argv[3]);
    }

    HWND hwnd = NULL;
    POINT pt = {0, 0};
    int cw = 0, ch = 0;
    if (!find_main_window(min_w, min_h, &hwnd, &pt, &cw, &ch)) {
        printf("NOWINDOW\n");
        return 1;
    }

    if (strcmp(cmd, "rect") == 0) {
        printf("CLIENT %ld %ld %d %d\n", pt.x, pt.y, cw, ch);
        return 0;
    }

    SetForegroundWindow(hwnd);

    if (strcmp(cmd, "move") == 0 && argc >= 4) {
        SetCursorPos((int)pt.x + atoi(argv[2]), (int)pt.y + atoi(argv[3]));
        return 0;
    }
    if (strcmp(cmd, "click") == 0 && argc >= 4) {
        do_click_screen((int)pt.x + atoi(argv[2]), (int)pt.y + atoi(argv[3]),
                        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP);
        return 0;
    }
    if (strcmp(cmd, "dblclick") == 0 && argc >= 4) {
        int sx = (int)pt.x + atoi(argv[2]);
        int sy = (int)pt.y + atoi(argv[3]);
        do_click_screen(sx, sy, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP);
        Sleep(80);
        do_click_screen(sx, sy, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP);
        return 0;
    }
    if (strcmp(cmd, "rclick") == 0 && argc >= 4) {
        do_click_screen((int)pt.x + atoi(argv[2]), (int)pt.y + atoi(argv[3]),
                        MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP);
        return 0;
    }
    if (strcmp(cmd, "wheel") == 0 && argc >= 3) {
        int delta = atoi(argv[2]);
        if (argc >= 5) {
            SetCursorPos((int)pt.x + atoi(argv[3]), (int)pt.y + atoi(argv[4]));
            Sleep(30);
        }
        mouse_event(MOUSEEVENTF_WHEEL, 0, 0, (DWORD)delta, 0);
        return 0;
    }
    if (strcmp(cmd, "key") == 0 && argc >= 3) {
        BYTE vk = (BYTE)atoi(argv[2]);
        keybd_event(vk, 0, 0, 0);
        Sleep(50);
        keybd_event(vk, 0, KEYEVENTF_KEYUP, 0);
        return 0;
    }
    if (strcmp(cmd, "keydown") == 0 && argc >= 3) {
        keybd_event((BYTE)atoi(argv[2]), 0, 0, 0);
        return 0;
    }
    if (strcmp(cmd, "keyup") == 0 && argc >= 3) {
        keybd_event((BYTE)atoi(argv[2]), 0, KEYEVENTF_KEYUP, 0);
        return 0;
    }

    fprintf(stderr, "unknown command or missing arguments: %s\n", cmd);
    return 2;
}
